#!/usr/bin/env python3
"""Host-controller entry point. The controller authenticates sha/tree/sha256.
Only the Git commit and compressed bytes are verifiable from a partial archive.
"""
import argparse
import ctypes
import fcntl
import gzip
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import secrets
import select
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from capacity import CAPACITY

ROOT = Path("/root/src/self-healing-agent-hub")
PROC = Path("/proc")
UNIT = "healing-hub.service"
HOST = "127.0.0.1"
PORT = 8790
MANIFEST = ".release-manifest.json"
JOURNAL = ".healing-hub.activate.json"
ENTRY = "apps/healing-hub/src/index.mjs"
PUBLIC = "apps/console/public"
TREES = ("apps/healing-hub/src", PUBLIC, "packages/framework/src", "packages/contract/src")
EXAMPLES = {"configs/healing-config.example.json", "configs/healing-rules.example.json"}
STORES = ("", "advanced", "issue-drafts", "test-retention", "trace-quality")
STATE = "console-state.json"
MARKER = "console-state.initialized"
LOCK = "console-state.lock"
API = "/api/healing/snapshot"
MIB = 1024 * 1024


class Refused(Exception):
    """Only constant diagnostic codes may reach the controller."""


def require(condition, code):
    if not condition:
        raise Refused(code)


def directory(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and path.resolve(strict=True) == path, "unsafe-directory")
    return info


def read(path, limit=32 * MIB):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "unsafe-file")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as src:
        opened = os.fstat(src.fileno())
        require(os.path.samestat(info, opened) and opened.st_nlink == 1, "file-replaced")
        body = src.read(limit + 1)
    require(len(body) <= limit, "file-too-large")
    return body


def unpack(bundle, release, target):
    compressed = read(bundle, CAPACITY["compressed_bytes"])
    require(hashlib.sha256(compressed).hexdigest() == release["sha256"], "digest")
    with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as stream:
        payload = stream.read(CAPACITY["tar_bytes"] + 1)
    require(len(payload) <= CAPACITY["tar_bytes"], "archive-size")
    parents = {str(p) for name in (*TREES, *EXAMPLES) for p in Path(name).parents}
    seen = set()
    files = {}
    runtime_bytes = 0
    with tarfile.open(fileobj=io.BytesIO(payload), mode="r:") as archive:
        require(archive.pax_headers.get("comment") == release["sha"], "archive-commit")
        for item in archive:
            name = item.name
            require(len(seen) < CAPACITY["entries"] and name not in seen and
                    re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*(/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*", name),
                    "archive-path")
            seen.add(name)
            below = any(name.startswith(prefix + "/") for prefix in TREES)
            require(not item.linkname and not item.sparse and item.size >= 0 and
                    item.pax_headers == {"comment": release["sha"]}, "archive-metadata")
            if item.isdir():
                require(not item.size and (below or name in TREES or name in parents), "archive-dir")
                continue
            require(item.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and
                    (below or name in EXAMPLES), "archive-file")
            runtime_bytes += item.size
            require(runtime_bytes <= CAPACITY["runtime_bytes"], "runtime-size")
            path = target / name
            path.parent.mkdir(parents=True, exist_ok=True)
            body = archive.extractfile(item).read()
            with path.open("xb") as out:
                out.write(body)
            path.chmod(0o755 if item.mode & 0o111 else 0o644)
            files[name] = hashlib.sha256(body).digest()
        require(len(payload) >= archive.offset + 1024 and not any(payload[archive.offset:]),
                "archive-trailer")
    require(EXAMPLES.union({ENTRY, PUBLIC + "/index.html"}) <= files.keys()
            and (PUBLIC + "/app.js" in files or PUBLIC + "/v20/app/muse-main.js" in files)
            and all(any(name.startswith(prefix + "/") for name in files) for prefix in TREES),
            "incomplete-runtime")
    return files


def preserve(path, info):
    if (info.st_uid, info.st_gid) != (os.geteuid(), os.getegid()):
        os.chown(path, info.st_uid, info.st_gid)
    path.chmod(stat.S_IMODE(info.st_mode))


def inventory(source, *, configs=False, dest=None, pid=None):
    """Fingerprint and optionally copy only owned persistent paths. Never copy locks."""
    result = {}
    size = 0

    def visit(path, depth):
        nonlocal size
        rel = path.relative_to(source)
        info = path.lstat()
        require(depth <= 24 and len(result) < 20000 and
                not info.st_mode & 0o7000, "unsafe-metadata")
        output = dest / rel if dest else None
        metadata = (info.st_uid, info.st_gid, info.st_mode)
        if stat.S_ISDIR(info.st_mode):
            directory(path)
            if output:
                output.mkdir(exist_ok=True)
            result[str(rel)] = metadata
            store = not configs and (not depth or str(rel) in STORES)
            for child in path.iterdir():
                name = child.name
                if configs and name.endswith(".example.json"):
                    continue
                if store:
                    if name == LOCK:
                        require(pid and json.loads(read(child, 4096))["pid"] == pid, "store-lock")
                        continue
                    if name not in (STATE, MARKER):
                        if depth or name not in (*STORES[1:], "lesson-git"):
                            continue
                        directory(child)
                    else:
                        require(stat.S_ISREG(child.lstat().st_mode), "invalid-store")
                visit(child, depth + 1)
            if output:
                preserve(output, info)
        else:
            body = read(path)
            size += len(body)
            require(size <= 256 * MIB, "copy-budget")
            result[str(rel)] = (*metadata, hashlib.sha256(body).digest())
            if output:
                with output.open("xb") as stream:
                    stream.write(body)
                preserve(output, info)

    directory(source)
    visit(source, 0)
    return result


def state_identity(data, *, idle=True):
    for store in STORES:
        folder = data / store
        if store and not folder.exists():
            continue
        directory(folder)
        path = folder / STATE
        if not path.exists():
            require(not (folder / MARKER).exists(), "state-marker")
            require(store, "missing-primary")
            continue
        value = json.loads(read(path))
        if store == "":
            tasks = value["tasks"]
            if idle:
                require(all("lease" not in t and t["status"]["status"] != "running"
                            for t in tasks), "worker-lease")
            identity = (value["revision"], task_keys(tasks))
        elif store == "advanced" and idle:
            require(all("lease" not in job and job["state"] != "running"
                        for job in value["jobs"]), "runner-lease")
    return identity


def task_keys(tasks):
    return sorted((t["task"]["id"], t["revision"], t["status"]["status"]) for t in tasks)


@dataclass(frozen=True)
class Runtime:
    pid: int
    node: Path
    data: Path
    token: str = field(repr=False)
    options: dict = field(repr=False)


def systemctl(*args):
    return subprocess.run(["systemctl", *args, UNIT], check=True, timeout=100,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout.strip()


def main_pid():
    return int(systemctl("show", "--property=MainPID", "--value"))


def inspect_process(root):
    pid = main_pid()
    require(pid > 1, "inactive")
    proc = PROC / str(pid)
    node = (proc / "exe").resolve(strict=True)
    argv = (proc / "cmdline").read_bytes().split(b"\0")
    require(node.name == "node" and
            any((proc / "cwd" / os.fsdecode(arg)).resolve() == root / ENTRY
                for arg in argv[1:] if arg.endswith(b"index.mjs")), "wrong-process")
    # Use systemd's effective values, never source the EnvironmentFile as shell code.
    env = dict(item.split(b"=", 1) for item in (proc / "environ").read_bytes().split(b"\0") if item)

    def get(key):
        return env.get(key.encode(), b"").decode().strip()

    require(get("PORT") == str(PORT) and get("HOST") in ("", HOST)
            and get("HEALING_SHARED_STATE") != "1", "service-settings")
    token = get("CONSOLE_API_TOKEN")
    require(re.fullmatch(r"[!-~]+", token) and token != get("HEALING_WORKER_TOKEN"), "auth-settings")
    options = {k: get(k) for k in ("HUB_ADVANCED_ENABLED", "HUB_ADVANCED_PROFILES_JSON")}
    return Runtime(pid, node, Path(get("HEALING_DATA_DIR")), token, options)


def running(root):
    runtime = inspect_process(root)
    proc = PROC / str(runtime.pid)
    # Check listener ownership before sending the management bearer.
    sockets = {row[9] for line in (proc / "net/tcp").read_text().splitlines()[1:]
               if (row := line.split())[1] == f"0100007F:{PORT:04X}" and row[3] == "0A"}
    owned = set()
    for fd in (proc / "fd").iterdir():
        try:
            owned.add(os.readlink(fd))
        except FileNotFoundError:
            continue
    require(len(sockets) == 1 and f"socket:[{next(iter(sockets))}]" in owned, "wrong-listener")
    require(main_pid() == runtime.pid, "process-drift")
    return runtime


def request(port, path, mime, token="", probe="", expected=200):
    conn = http.client.HTTPConnection(HOST, port, timeout=6)
    headers = {}
    if token:
        headers["Authorization"] = "Bearer " + token
    if probe:
        headers["X-Probe"] = probe
    try:
        conn.request("GET", path, headers=headers)
        response = conn.getresponse()
        require(response.status == expected and response.headers.get_content_type() == mime, "http")
        body = response.read(64 * MIB + 1)
        require(0 < len(body) <= 64 * MIB, "response-size")
        return body
    finally:
        conn.close()


def health(root, port, token, probe=""):
    public = root / PUBLIC
    html = request(port, "/", "text/html", probe=probe)
    muse = b'src="./v20/app/muse-main.js"' in html
    script_name = "v20/app/muse-main.js" if muse else "app.js"
    require(html == read(public / "index.html", CAPACITY["runtime_bytes"]) and b'name="console-default-mode" content="live"' in html
            and (muse or b'src="./app.js"' in html), "entry-html")
    script = request(port, "/" + script_name, "text/javascript", probe=probe)
    require(script == read(public / script_name, CAPACITY["runtime_bytes"]), "entry-script")
    request(port, API, "application/json", probe=probe, expected=401)
    snap = json.loads(request(port, API, "application/json", token, probe))
    require(snap["auth"]["required"] is True and snap["mode"] == "live" and snap["apiVersion"] == 1
            and snap["storage"]["status"] == "ready" and not snap.get("testRetentionError"), "snapshot")
    for name, key in (("config", "configSource"), ("rules", "rulesSource")):
        configured = (root / "configs" / f"healing-{name}.json").exists()
        require(snap[key] == ("configured" if configured else "example"), "config-source")
    return snap


# The trusted runtime's snapshot handler normally takes locks and may try to
# persist a migration. Grant writes to disposable lock names only, never state.
PROBE = r"""
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { once } from 'node:events';
let forbidden = false;
function deny() { forbidden = true; throw Error('offline'); }
globalThis.fetch = deny;
Socket.prototype.connect = deny;
const dataDir = process.env.HEALING_DATA_DIR;
const dirs = JSON.parse(process.env.STORE_DIRS);
fs.mkdir = async path => { if (!dirs.includes(path)) deny(); };
syncBuiltinESMExports();
const { createConsoleServer } = await import('./apps/healing-hub/src/console-server.mjs');
const { MANDATORY_EDIT_PATHS } = await import('./packages/framework/src/candidate.mjs');
const server = createConsoleServer({
  dataDir, consoleToken: process.env.PROBE_TOKEN, workerToken: '',
  integrationsFetch: deny, grafanaFetch: deny,
});
const [handle] = server.listeners('request');
server.removeAllListeners('request');
const allowed = new Set(JSON.parse(process.env.PROBE_PATHS));
server.on('request', (req, res) => {
  if (req.method !== 'GET' || !allowed.has(req.url) ||
      req.headers['x-probe'] !== process.env.PROBE_TOKEN) {
    res.writeHead(403).end();
    return;
  }
  handle(req, res);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
console.log(JSON.stringify([server.address().port, MANDATORY_EDIT_PATHS]));
process.stdin.resume();
await once(process.stdin, 'end');
await server.shutdown();
if (forbidden) process.exitCode = 1;
"""


def preflight(root, data, runtime):
    script_entry = PUBLIC + ("/v20/app/muse-main.js" if b"muse-main.js" in (root / PUBLIC / "index.html").read_bytes() else "/app.js")
    for entry in (ENTRY, script_entry):
        check = subprocess.run([runtime.node, "--check", "--input-type=module"],
                               input=read(root / entry, CAPACITY["runtime_bytes"]), cwd=root, env={}, timeout=8,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        require(check.returncode == 0, "syntax")
    dirs = [data / name for name in STORES]
    for folder in dirs:
        folder.mkdir(exist_ok=True)
        # Mirror console-store's first open of legacy data only in the disposable copy.
        marker = folder / MARKER
        if (folder / STATE).exists() and not marker.exists():
            marker.touch(mode=0o600, exist_ok=False)
    before = inventory(data)
    paths = ["/", "/app.js", "/v20/app/muse-main.js", API]
    if (data / "issue-drafts" / STATE).exists():
        paths.append("/api/healing/workbench/issue-draft?number=1")
    if runtime.options.get("HUB_ADVANCED_ENABLED") == "1":
        paths.extend(["/api/healing/advanced/jobs", "/api/healing/advanced/test-retention"])
        if (root / "apps/healing-hub/src/trace-quality.mjs").is_file():
            paths.append("/api/healing/advanced/trace-quality")
    token = secrets.token_hex(32)
    env = {**runtime.options, "HEALING_DATA_DIR": str(data), "HUB_METRICS_SAMPLING": "0",
           "PROBE_TOKEN": token, "PROBE_PATHS": json.dumps(paths),
           "STORE_DIRS": json.dumps(list(map(str, dirs)))}
    cmd = [runtime.node, "--permission", f"--allow-fs-read={root}", f"--allow-fs-read={data}",
           *(f"--allow-fs-write={folder / LOCK}" for folder in dirs),
           "--input-type=module", "-e", PROBE]
    with subprocess.Popen(cmd, cwd=root, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        try:
            require(select.select([proc.stdout], [], [], 12)[0], "probe-timeout")
            port, mandatory = json.loads(os.read(proc.stdout.fileno(), 4096))
            require(0 < port <= 65535 and port != PORT, "probe-port")
            snap = health(root, port, token, token)
            for path in paths[3:]:
                json.loads(request(port, path, "application/json", token, token))
            proc.stdin.close()
            require(proc.wait(timeout=8) == 0, "probe-exit")
        finally:
            if proc.poll() is None:
                proc.kill()
    require(before == inventory(data), "probe-write")
    return snap, mandatory


def check_safety(current, candidate, mandatory):
    previous = dict(current)
    proposed = dict(candidate)
    old_paths = previous.pop("protectedPaths", [])
    new_paths = proposed.pop("protectedPaths", None)
    require(all(isinstance(paths, list) and all(isinstance(p, str) for p in paths)
                for paths in (old_paths, new_paths, mandatory))
            and mandatory and set(new_paths) == set(old_paths).union(mandatory)
            and json.dumps(previous, sort_keys=True) == json.dumps(proposed, sort_keys=True),
            "incompatible-snapshot")


def exchange(left, right):
    # Both names always exist. Do not emulate this with two renames.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(left), -100, os.fsencode(right), 2) != 0:
        raise OSError(ctypes.get_errno(), "renameat2(RENAME_EXCHANGE)")


def check_identity(snap, identity):
    require((snap["revision"], task_keys(snap["tasks"])) == identity, "state-mismatch")


def wait_for_service(root):
    deadline = time.monotonic() + 20
    while True:
        try:
            return running(root)
        except (Refused, FileNotFoundError, ProcessLookupError, PermissionError) as error:
            # Type=simple may expose the launcher PID before exec and socket binding.
            # Never make an authenticated request until running() verifies both.
            if time.monotonic() >= deadline or (isinstance(error, Refused)
                                               and str(error) not in ("inactive", "wrong-process", "wrong-listener")):
                raise
            time.sleep(0.25)


def project_digest(project):
    return hashlib.sha256(json.dumps(project, sort_keys=True).encode()).hexdigest()


def verify_service(snap, current, record):
    require(project_digest(snap["project"]) == record["project"] and snap["revision"] >= record["revision"]
            and main_pid() == current.pid, "health-mismatch")
    check_identity(snap, state_identity(current.data, idle=False))


def start_and_check(root, previous, record):
    systemctl("start")
    current = wait_for_service(root)
    if previous:
        require((current.node, current.data, current.token, current.options) ==
                (previous.node, previous.data, previous.token, previous.options), "service-changed")
    require(str(current.data) == record["data"], "service-changed")
    verify_service(health(root, PORT, current.token), current, record)


@contextmanager
def activation_lock(root):
    parent = root.parent
    directory(parent)
    with os.fdopen(os.open(parent / ".healing-hub.activate.lock",
                           os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+b") as lock:
        require(os.fstat(lock.fileno()).st_nlink == 1, "unsafe-deploy-lock")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield parent / JOURNAL


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def phase(journal, record, name):
    # Persist intent before each destructive step. The two inode identities
    # disambiguate SIGKILL on either side of the atomic directory exchange.
    with tempfile.NamedTemporaryFile(dir=journal.parent, prefix=JOURNAL + ".", delete=False) as tmp:
        tmp.write(json.dumps(dict(record, phase=name)).encode())
        tmp.flush()
        os.fsync(tmp.fileno())
    Path(tmp.name).replace(journal)
    sync_dir(journal.parent)


def finish(journal):
    journal.unlink()
    sync_dir(journal.parent)


def tree_identity(path):
    info = directory(path)
    return [info.st_dev, info.st_ino, hashlib.sha256(read(path / MANIFEST, MIB)).hexdigest()]


def recover(root):
    with activation_lock(root) as journal:
        if not os.path.lexists(journal):
            return {"status": "no-interruption"}
        info = journal.lstat()
        require(info.st_uid == os.geteuid() and not info.st_mode & 0o077, "journal-owner")
        record = json.loads(read(journal, 16384))
        name = record["backup"]
        require(record["root"] == str(root) and re.fullmatch("[0-9a-f]{40}", record["sha"])
                and re.fullmatch(r"\.hub-backup-" + record["sha"][:12] + "-[a-z0-9_]{8}", name)
                and record["phase"] in ("stopping", "swapping", "starting", "rollback"),
                "journal-scope")
        saved = root.parent / name
        directory(saved)
        slot = saved / "runtime"
        pair = [tree_identity(root), tree_identity(slot)]
        original = [record["original"], record["candidate"]]
        swapped = pair == original[::-1]
        require((swapped and record["phase"] != "stopping") or
                (pair == original and record["phase"] != "starting"), "recovery-drift")
        require(json.loads(read((root if swapped else slot) / MANIFEST))["sha"] == record["sha"],
                "recovery-release")
        def complete(status):
            sha = json.loads(read(root / MANIFEST, MIB)).get("sha")
            if not isinstance(sha, str) or not re.fullmatch("[0-9a-fA-F]{40}", sha):
                sha = None
            finish(journal)
            return {"backup": name, "target": record["sha"], "sha": sha, "status": status}

        pid = main_pid()
        if pid:
            try:
                current = wait_for_service(root)
            except Refused as error:
                if str(error) != "wrong-listener" or not swapped:
                    raise
                # A process can be alive but never bind. Do not send it any secret.
                current = inspect_process(root)
                listening = False
            else:
                listening = True
            require(current.pid == pid and str(current.data) == record["data"], "process-drift")
            if listening:
                try:
                    snap = health(root, PORT, current.token)
                except (Refused, http.client.HTTPException, OSError, ValueError, KeyError):
                    if not swapped:
                        raise
                else:
                    verify_service(snap, current, record)
                    return complete("healthy")
            inspect = running if listening else inspect_process
            require(main_pid() == pid and inspect(root) == current, "process-drift")
            require([tree_identity(root), tree_identity(slot)] == pair, "recovery-drift")
            phase(journal, record, "rollback")
            systemctl("stop")
        require(main_pid() == 0 and [tree_identity(root), tree_identity(slot)] == pair, "recovery-drift")
        if swapped:
            phase(journal, record, "rollback")
            exchange(root, slot)
        require(tree_identity(root) == record["original"], "rollback-identity")
        start_and_check(root, None, record)
        return complete("recovered")


def assert_target(sha):
    controller = Path(__file__).resolve().with_name("release.py")
    result = subprocess.run([sys.executable, controller, "--assert-target", sha],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=180)
    require(result.returncode == 0, "production-gate")


def activate(bundle, release, root=ROOT, *, production_gate=False):
    with activation_lock(root) as journal:
        require(not os.path.lexists(journal), "recovery-required")
        with tempfile.TemporaryDirectory(prefix=".hub-check-", dir=root.parent) as work:
            return prepare(bundle, release, root, Path(work), journal, production_gate)


def verify_heartbeat(old_dir, fresh_dir, old_files, fresh_files):
    # A claim with an empty queue updates the registered worker timestamps.
    require(old_files.keys() == fresh_files.keys() and
            {key for key in old_files if old_files[key] != fresh_files[key]} == {STATE}
            and old_files[STATE][:-1] == fresh_files[STATE][:-1], "live-drift")
    old, fresh = [json.loads(read(folder / STATE)) for folder in (old_dir, fresh_dir)]
    require(fresh.pop("revision") > old.pop("revision"), "live-drift")
    updates = 0
    for before, after in zip(old.get("workers", []), fresh.get("workers", [])):
        if before != after:
            require(before.pop("lastSeenAt") < after.pop("lastSeenAt"), "live-drift")
            updates += 1
    require(updates and old == fresh, "live-drift")


def prepare(bundle, release, root, work, journal, production_gate):
    original = directory(root)
    require(original.st_dev == work.stat().st_dev and
            not os.path.lexists(root / ".healing-hub-env"), "live-layout")
    stage = work / "runtime"
    stage.mkdir()
    files = unpack(bundle, release, stage)
    old_manifest = read(root / MANIFEST, MIB)
    old = json.loads(old_manifest)
    require(isinstance(old, dict) and old, "old-manifest")
    runtime = running(root)
    data = runtime.data
    directory(data)
    require(data != root and root not in data.parents and data not in root.parents, "data-overlap")
    configs = inventory(root / "configs", configs=True, dest=stage / "configs")
    if production_gate:
        # Worker polls during remote verification must precede the stability window.
        assert_target(release["sha"])
        require(running(root) == runtime, "process-drift")
    backup = work / "data"
    baseline = inventory(data, dest=backup, pid=runtime.pid)
    def validate_backup(backup):
        identity = state_identity(backup)
        with tempfile.TemporaryDirectory(dir=work) as probe:
            inventory(backup, dest=Path(probe))
            candidate, mandatory = preflight(stage, Path(probe), runtime)
        check_identity(candidate, identity)
        require(running(root) == runtime, "process-drift")
        current = health(root, PORT, runtime.token)
        check_identity(current, identity)
        check_safety(current["safety"], candidate["safety"], mandatory)
        for key in ("project", "configSource", "rulesSource", "configRevisions",
                    "rulesVersion", "rules", "monitoring", "triggers"):
            require(candidate[key] == current[key], "incompatible-snapshot")

        return current

    current = validate_backup(backup)

    def unchanged(pid):
        require(os.path.samestat(original, directory(root)) and
                read(root / MANIFEST, MIB) == old_manifest and
                inventory(root / "configs", configs=True) == configs and
                inventory(data, pid=pid) == baseline, "live-drift")

    if production_gate:
        assert_target(release["sha"])
        if inventory(data, pid=runtime.pid) != baseline:
            fresh = work / "current"
            latest = inventory(data, dest=fresh, pid=runtime.pid)
            verify_heartbeat(backup, fresh, baseline, latest)
            current = validate_backup(fresh)
            baseline, backup = latest, fresh
    unchanged(runtime.pid)
    require(running(root) == runtime, "process-drift")
    if old.get("sha") == release["sha"]:
        require(all(old.get(k) == v for k, v in release.items()), "conflicting-release")
        for path, digest in files.items():
            require(hashlib.sha256(read(root / path, CAPACITY["runtime_bytes"])).digest() == digest, "runtime-drift")
        return "unchanged", None

    (stage / MANIFEST).write_text(json.dumps(release) + "\n")
    preserve(stage, original)
    # The exchange destination must never be owned by TemporaryDirectory:
    # it becomes the sole old code tree, even on interrupted recovery.
    saved = Path(tempfile.mkdtemp(prefix=".hub-backup-" + release["sha"][:12] + "-", dir=root.parent))
    slot = saved / "runtime"
    backup.rename(saved / "data")
    stage.rename(slot)
    candidate_info = directory(slot)
    record = dict(root=str(root), backup=saved.name, sha=release["sha"], data=str(data),
                  original=tree_identity(root), candidate=tree_identity(slot),
                  project=project_digest(current["project"]), revision=current["revision"])
    sync_dir(saved)
    phase(journal, record, "stopping")
    try:
        systemctl("stop")
        require(main_pid() == 0, "stop-failed")
        unchanged(None)
        phase(journal, record, "swapping")
        exchange(root, slot)
        phase(journal, record, "starting")
        start_and_check(root, runtime, record)
    except BaseException as failure:
        try:
            if os.path.samestat(directory(root), candidate_info):
                phase(journal, record, "rollback")
                systemctl("stop")
                require(main_pid() == 0 and os.path.samestat(original, directory(slot)), "rollback-stop")
                exchange(root, slot)
            require(os.path.samestat(original, directory(root)), "rollback-identity")
            # Never restore data automatically. A new client may have committed.
            start_and_check(root, runtime, record)
            finish(journal)
        except BaseException as recovery:
            raise Refused("recovery-required", saved.name) from recovery
        raise Refused("rolled-back", saved.name) from failure
    finish(journal)
    return "activated", saved.name


def interrupt(signum, frame):
    raise InterruptedError()


def main(argv=None):
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--recover", action="store_true")
    parser.add_argument("--production-gate", action="store_true")
    parser.add_argument("--bundle", type=Path)
    for key in ("sha", "tree", "digest"):
        parser.add_argument("--" + key)
    args = parser.parse_args(argv)
    result = {"status": "refused"}
    code = 1
    try:
        if args.recover:
            require(not args.production_gate and
                    all(value is None for value in (args.bundle, args.sha, args.tree, args.digest)),
                    "recovery-arguments")
            print(json.dumps(recover(ROOT), separators=(",", ":")))
            return 0
        require(args.bundle and args.sha and args.tree and args.digest, "missing-release")
        release = {}
        for key, value, length in (("sha", args.sha, 40), ("tree", args.tree, 40),
                                   ("sha256", args.digest, 64)):
            require(len(value) == length and re.fullmatch("[A-Fa-f0-9]+", value), "invalid-release")
            release[key] = value.lower()
        result.update(release)
        require(args.bundle.is_absolute(), "bundle-path")
        if args.production_gate:
            status, backup = activate(args.bundle, release, production_gate=True)
        else:
            status, backup = activate(args.bundle, release)
        result.update(status=status, backup=backup)
        code = 0
    except Refused as error:
        cause = error.__context__
        if cause is not None:
            result["cause"] = (cause.args[0] if isinstance(cause, Refused) else type(cause).__name__)
            if cause.__context__:
                first = cause.__context__
                result["prior"] = (first.args[0] if isinstance(first, Refused) else type(first).__name__)
        if len(error.args) == 2:
            result.update(status=error.args[0], backup=error.args[1])
        else:
            result.update(reason=error.args[0])
    except (Exception, KeyboardInterrupt) as error:
        result.update(reason=type(error).__name__)
    print(json.dumps(result, separators=(",", ":")))
    return code


if __name__ == "__main__":
    os.umask(0o077)
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(sig, interrupt)
    sys.exit(main())
