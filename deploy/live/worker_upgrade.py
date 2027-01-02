#!/usr/bin/env python3
"""Offline, one-shot migration for the running diagnostic Worker on 120.

Run as the service owner (root). Only the service itself resumes normal polling.
The caller supplies a trusted digest. Independently pin the Git archive's contents.
"""
import argparse
import ctypes
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from dataclasses import dataclass, field

ROOT = Path("/opt/healing-worker/source")
PROC = Path("/proc")
UNIT = "healing-worker.service"
TARGET = "46109512cca40771053c3b2ddefe5b7269289410"
NODE = "v22.21.0"
TREES = ("apps/healing-worker/src", "packages/framework/src", "packages/contract/src")
ENTRY = TREES[0] + "/index.mjs"
MIB = 1024 * 1024
# SHA-256 of sorted (relative path, NUL, binary SHA-256) pairs from git archive.
PAYLOAD = "e1e0fbc18009ed0f078104719b5ba870d7b2adb5238fbc1271c7686db1ff396a"

# Git tree IDs for the original 120 install, f7df152 and pre-triage 2727b07.
# Older installations may omit unused contract sources and framework TS types.
LEGACY = {
    "5087c3490243e268560ed8422bac99c0388ed08a": (
        "eef67914cfe647d0d4924aaa4ec257010e4619d1", "d391b3c10cbd6a2165656c069d89cf1c1e499d23",
        "60305d7a1bbb4f00b99c06b9f4a2f6cf03c19ea6"),
    "cdc37a330b2e14e35ebbda73999701211beba52d": (
        "eef67914cfe647d0d4924aaa4ec257010e4619d1", "d391b3c10cbd6a2165656c069d89cf1c1e499d23",
        "8776a8caf6a7c22c647537dbf93257da1975b041"),
    "938ffe181702e18e34a2ebbf0afc34fd8b593d30": (
        "5f7dbb2516976f58d425fd5dfa723954f3fa128f", "b33c0993d9aece953aaa24c6a4dcc932abb1b8c4",
        "8776a8caf6a7c22c647537dbf93257da1975b041"),
}


class Refused(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refused(code)


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "E_DUPLICATE")
    return result


def decode(raw):
    def invalid(_):
        raise Refused("E_JSON")

    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique, parse_constant=invalid)


def directory(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and path.resolve(strict=True) == path
            and info.st_uid == os.geteuid() and not info.st_mode & 0o7002, "E_DIRECTORY")
    return info


def read(path, limit=MIB):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "E_FILE")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        require(os.path.samestat(info, os.fstat(stream.fileno())), "E_REPLACED")
        data = stream.read(limit + 1)
    require(len(data) <= limit, "E_LIMIT")
    return data


def payload(files):
    return hashlib.sha256(b"".join(
        name.encode() + b"\0" + hashlib.sha256(files[name]).digest()
        for name in sorted(files)
    )).hexdigest()


def archive(args):
    require(args.sha == TARGET and args.bundle.is_absolute()
            and re.fullmatch("[0-9a-f]{64}", args.digest), "E_ARGUMENT")
    raw = read(args.bundle, 2 * MIB)
    require(hashlib.sha256(raw).hexdigest() == args.digest, "E_DIGEST")
    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
        body = stream.read(4 * MIB + 1)
    require(len(body) <= 4 * MIB, "E_LIMIT")
    files, dirs = {}, set()
    with tarfile.open(fileobj=io.BytesIO(body), mode="r:") as tar:
        require(tar.pax_headers.get("comment") == TARGET, "E_COMMIT")
        for member in tar:
            name = member.name
            require(len(files) + len(dirs) < 100 and name not in files and name not in dirs
                    and re.fullmatch(r"[\w.-]+(?:/[\w.-]+)*", name, re.ASCII)
                    and not {".", ".."}.intersection(name.split("/")), "E_MEMBER")
            if member.isdir():
                require(member.size == 0, "E_MEMBER")
                dirs.add(name)
            else:
                require(member.type in (tarfile.REGTYPE, tarfile.AREGTYPE)
                        and not member.issparse() and 0 < member.size <= MIB
                        and name.startswith(tuple(t + "/" for t in TREES))
                        and not member.mode & 0o7111, "E_MEMBER")
                files[name] = tar.extractfile(member).read()
    parents = {str(p) for name in files for p in Path(name).parents if p != Path(".")}
    require(dirs == parents and payload(files) == PAYLOAD, "E_PAYLOAD")
    return files


def git_object(kind, data):
    return hashlib.sha1(kind + b" " + str(len(data)).encode() + b"\0" + data).digest()


def verify_legacy(worker, framework, contract):
    # 120 retained its original contract alongside the full f7df152 framework.
    if (worker, framework, contract) == (
        "cdc37a330b2e14e35ebbda73999701211beba52d",
        "eef67914cfe647d0d4924aaa4ec257010e4619d1",
        "60305d7a1bbb4f00b99c06b9f4a2f6cf03c19ea6",
    ):
        return
    expected = LEGACY.get(worker)
    require(expected and framework in expected[:2] and contract in (None, expected[2]), "E_SOURCE")


def inventory(root):
    meta, files = {}, {}
    device = directory(root).st_dev

    def remember(path, info):
        require(info.st_dev == device and info.st_uid == os.geteuid()
                and info.st_gid == os.getegid() and not info.st_mode & 0o7002, "E_METADATA")
        meta[str(path.relative_to(root))] = (info.st_ino, stat.S_IMODE(info.st_mode))

    def tree(path):
        remember(path, directory(path))
        entries = []
        for child in path.iterdir():
            require(len(meta) < 100 and len(child.relative_to(root).parts) <= 6, "E_SOURCE")
            info = child.lstat()
            name = os.fsencode(child.name)
            if stat.S_ISDIR(info.st_mode):
                entries.append((name + b"/", b"40000 " + name + b"\0" + tree(child)))
            else:
                require(not info.st_mode & 0o111, "E_MODE")
                remember(child, info)
                data = files[str(child.relative_to(root))] = read(child)
                entries.append((name, b"100644 " + name + b"\0" + git_object(b"blob", data)))
        return git_object(b"tree", b"".join(value for _, value in sorted(entries)))

    ids = []
    for relative in TREES:
        path = root / relative
        for parent in (root, path.parent.parent, path.parent):
            if os.path.lexists(parent):
                remember(parent, directory(parent))
        if relative == TREES[2] and not os.path.lexists(path):
            ids.append(None)
        else:
            ids.append(tree(path).hex())
    fingerprint = payload(files)
    if fingerprint != PAYLOAD:
        verify_legacy(*ids)
    return fingerprint, meta


def stage_files(stage, files, meta):
    stage.mkdir(mode=0o700)
    for name, data in files.items():
        path = stage / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as out:
            out.write(data)
    for path in [*stage.rglob("*"), stage]:
        mode = meta.get(str(path.relative_to(stage)))
        path.chmod(mode[1] if mode else (0o700 if path.is_dir() else 0o600))
    result = inventory(stage)
    require(result[0] == PAYLOAD, "E_STAGE")
    return result


def systemctl(*args):
    return subprocess.run(
        ["/usr/bin/systemctl", *args, UNIT], timeout=100, check=True, text=True,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ).stdout.strip()


def status():
    keys = "Id,LoadState,ActiveState,SubState,MainPID,WorkingDirectory,NeedDaemonReload,NRestarts"
    output = systemctl("show", "--property=" + keys)
    values = unique([line.split("=", 1) for line in output.splitlines()])
    require(values["Id"] == UNIT and values["LoadState"] == "loaded"
            and values["WorkingDirectory"] == str(ROOT) and values["NeedDaemonReload"] == "no", "E_UNIT")
    return values["ActiveState"], values["SubState"], int(values["MainPID"]), int(values["NRestarts"])


def external(base, value):
    path = base / value
    absolute = Path(os.path.abspath(path))
    require(path.resolve(strict=True) == absolute and absolute != ROOT
            and ROOT not in absolute.parents and absolute not in ROOT.parents, "E_EXTERNAL")
    return absolute


@dataclass(frozen=True)
class Runtime:
    pid: int
    restarts: int
    node: Path
    config: Path
    raw: bytes = field(repr=False)
    data: Path
    identity: dict
    tokens: dict = field(repr=False)


def running():
    active, sub, pid, restarts = status()
    require((active, sub) == ("active", "running") and pid > 1, "E_INACTIVE")
    proc = PROC / str(pid)
    node = (proc / "exe").resolve(strict=True)
    argv = (proc / "cmdline").read_bytes().rstrip(b"\0").decode().split("\0")
    require(node.name == "node" and ROOT not in node.parents
            and (proc / "cwd").samefile(ROOT) and proc.stat().st_uid == os.geteuid()
            and len(argv) == 4 and argv[2] == "--config"
            and ROOT / argv[1] == ROOT / ENTRY, "E_PROCESS")
    config = external(ROOT, argv[3])
    raw = read(config)
    cfg = decode(raw)
    require(cfg.get("publish", {}).get("enabled") is False, "E_PUBLISH")
    data = external(config.parent, cfg["dataDir"])
    require(stat.S_IMODE(directory(data).st_mode) == 0o700, "E_DATA")
    external(config.parent, cfg["repository"]["localPath"])
    identity = dict(workerId=cfg["workerId"], engineId=cfg.get("engineId", "fast"),
                    repo=cfg["repository"]["fullName"], branch=cfg["repository"].get("branch", "main"))
    env = unique([item.split(b"=", 1) for item in (proc / "environ").read_bytes().split(b"\0") if item])
    tokens = {}
    for section, default in (("hub", "HEALING_WORKER_TOKEN"), ("model", "HEALING_MODEL_TOKEN"),
                             ("github", "HEALING_GITHUB_WRITE_TOKEN")):
        key = cfg.get(section, {}).get("tokenEnv", default)
        require(re.fullmatch("[A-Z_][A-Z_0-9]*", key) and not key.startswith(
            ("NODE_", "LD_", "DYLD_", "OPENSSL_", "UV_")) and key.encode() in env, "E_CREDENTIAL")
        tokens[key] = env[key.encode()].decode()
    return Runtime(pid, restarts, node, config, raw, data, identity, tokens)


def journal(runtime, pid):
    data = runtime.data
    require(stat.S_IMODE(directory(data).st_mode) == 0o700 and
            not any(data.glob(".journal-*.tmp")), "E_DATA")
    lock = data / "worker.lock"
    if pid is None:
        require(not os.path.lexists(lock), "E_LOCK")
        owner = None
    else:
        owner = decode(read(lock))
        require(owner["pid"] == pid and owner["host"] == os.uname().nodename
                and re.fullmatch("[0-9a-f-]{36}", owner["id"]), "E_LOCK")
    path = data / "journal.json"
    require(stat.S_IMODE(path.lstat().st_mode) == 0o600, "E_JOURNAL_MODE")
    raw = read(path, 64 * MIB)
    state = decode(raw)
    require(set(state) == {"version", "records"} and type(state["version"]) is int
            and state["version"] == 1 and isinstance(state["records"], dict), "E_JOURNAL")
    records = state["records"]
    require(records.pop("__identity__", None) == runtime.identity, "E_IDENTITY")
    for key, record in records.items():
        require(isinstance(record, dict) and record.get("state") == "done"
                and set(record) <= {"state", "claim", "known", "resourceVersion", "resources",
                                    "id", "cancelRequested", "stopReason"}
                and record.get("id", key) == key and record.get("known") == {}
                and type(record.get("resourceVersion")) is int and record["resourceVersion"] == 1
                and "resources" in record and record["resources"] is None, "E_BUSY")
        claim = record["claim"]
        task = claim["task"]["task"]
        require(key and task["id"] == key and claim["lease"]["phase"] == "diagnose"
                and claim["lease"]["id"] and task["payload"]["repo"] == runtime.identity["repo"]
                and task["payload"]["branch"] == runtime.identity["branch"], "E_CLAIM")
    return hashlib.sha256(raw).digest(), owner


def check_config(runtime, stage):
    def node(*args):
        return subprocess.run(
            [str(runtime.node), *args], cwd=stage, env=runtime.tokens, timeout=20,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )

    version = node("--version")
    require(version.returncode == 0 and version.stdout.strip() == NODE.encode(), "E_NODE")
    check = node(ENTRY, "--config", str(runtime.config), "--check-config")
    require(check.returncode == 0, "E_CHECK")
    result = decode(check.stdout)
    require(result.get("valid") is True and result.get("credentialsConfigured") is True
            and result.get("publishingEnabled") is False and result.get("remoteConnectivityChecked") is False
            and result.get("workerId") == runtime.identity["workerId"]
            and result.get("repository") == runtime.identity["repo"]
            and result.get("engineId") == runtime.identity["engineId"]
            and result.get("branch") == runtime.identity["branch"], "E_READINESS")


def exchange(left, right):
    # Linux renameat2(RENAME_EXCHANGE). Never leave the service path absent.
    libc = ctypes.CDLL(None, use_errno=True)
    require(libc.renameat2(-100, os.fsencode(left), -100, os.fsencode(right), 2) == 0, "E_EXCHANGE")


def stopped():
    require(status()[:3] == ("inactive", "dead", 0), "E_STOP")


def start(previous):
    systemctl("start")
    first = status()
    pid = first[2]
    require(first[:2] == ("active", "running") and pid > 1 and pid != previous.pid
            and first[3] == 0, "E_START")
    lock = previous.data / "worker.lock"
    for _ in range(80):
        if os.path.lexists(lock) and lock.lstat().st_size:
            break
        time.sleep(0.1)
    time.sleep(2)
    live = running()
    require(status() == first and live.pid == pid and live.node == previous.node
            and live.config == previous.config and live.raw == previous.raw
            and live.tokens == previous.tokens and live.data == previous.data
            and decode(read(lock))["pid"] == pid, "E_RESTART")


def switch(runtime, baseline, original, stage, candidate):
    # This slot must survive every exit, including a failed reverse exchange.
    saved = Path(tempfile.mkdtemp(prefix=".worker-backup-", dir=ROOT.parent))
    slot = saved / "source"
    stage.rename(slot)

    def unchanged():
        require(read(runtime.config) == runtime.raw and inventory(ROOT) == original
                and journal(runtime, None)[0] == baseline, "E_DRIFT")

    try:
        systemctl("stop")
        stopped()
        unchanged()
        require(inventory(slot) == candidate, "E_STAGE")
        exchange(ROOT, slot)
        require(inventory(ROOT) == candidate and inventory(slot) == original, "E_SWITCH")
        start(runtime)
    except BaseException:
        try:
            if directory(ROOT).st_ino == candidate[1]["."][0]:
                if status()[:3] != ("inactive", "dead", 0):
                    systemctl("stop")
                stopped()
                require(inventory(slot) == original, "E_BACKUP")
                exchange(ROOT, slot)
            if status()[:3] == ("inactive", "dead", 0):
                # Never replay a new or ambiguous lease under the legacy protocol.
                unchanged()
                start(runtime)
            else:
                require(running() == runtime and inventory(ROOT) == original, "E_RECOVERY")
        except BaseException:
            raise Refused("E_RECOVERY_REQUIRED") from None
        raise Refused("E_ROLLED_BACK") from None
    return "APPLIED " + saved.name


def upgrade(args):
    files = archive(args)
    parent = ROOT.parent
    info = directory(parent)
    require(not info.st_mode & 0o022 and directory(ROOT).st_dev == info.st_dev, "E_LAYOUT")
    fd = os.open(parent, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        original = inventory(ROOT)
        runtime = running()
        baseline, owner = journal(runtime, runtime.pid)
        with tempfile.TemporaryDirectory(prefix=".worker-check-", dir=parent) as tmp:
            stage = Path(tmp) / "source"
            candidate = stage_files(stage, files, original[1])
            check_config(runtime, stage)
            require(inventory(ROOT) == original and running() == runtime
                    and journal(runtime, runtime.pid) == (baseline, owner)
                    and inventory(stage) == candidate, "E_DRIFT")
            if original[0] == PAYLOAD:
                return "UNCHANGED"
            if not args.apply:
                return "DRY_RUN_OK"
            return switch(runtime, baseline, original, stage, candidate)
    finally:
        os.close(fd)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Refused("E_ARGUMENT")


def main(argv=None):
    parser = Parser(allow_abbrev=False)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--digest", required=True)
    parser.add_argument("--apply", action="store_true")
    try:
        print(upgrade(parser.parse_args(argv)))
        return 0
    except Refused as error:
        code = str(error)
    except (KeyboardInterrupt, InterruptedError):
        code = "E_INTERRUPTED"
    except Exception:
        code = "E_PREFLIGHT"
    print(code, file=sys.stderr)
    return 1


def interrupt(signum, frame):
    raise InterruptedError()


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    sys.exit(main())
