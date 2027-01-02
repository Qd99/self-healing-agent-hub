"""Offline tests. Real Git archive, Hub, state store and loopback HTTP.
Only systemd/proc and the Darwin equivalent of renameat2 are substituted.
"""
import contextlib
import ctypes
import hashlib
import io
import json
import os
from pathlib import Path
import select
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import activate as a
else:
    import activate as a

REPO = Path(__file__).resolve().parents[2]
NODE = shutil.which("node")
SECRET = "synthetic-console-token-only"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=REPO)


def darwin_exchange(left, right):
    if ctypes.CDLL(None, use_errno=True).renamex_np(os.fsencode(left), os.fsencode(right), 2):
        raise OSError(ctypes.get_errno(), "RENAME_SWAP")


class Fixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sha = git("rev-parse", "HEAD").decode().strip()
        cls.tree = git("rev-parse", "HEAD^{tree}").decode().strip()
        cls.archive = git("archive", "--format=tar.gz", cls.sha, "--", *a.TREES, *sorted(a.EXAMPLES))
        cls.release = dict(sha=cls.sha, tree=cls.tree, sha256=hashlib.sha256(cls.archive).hexdigest())

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.parent = Path(temp.name).resolve()
        self.bundle = self.parent / "runtime.tgz"
        self.bundle.write_bytes(self.archive)
        self.root = self.parent / "hub"
        self.root.mkdir()

    def mock(self, target, **kwargs):
        p = patch.object(a, target, **kwargs)
        self.addCleanup(p.stop)
        return p.start()


class Archive(Fixture):
    def test_simple_unit_waits_for_exec_before_probing(self):
        expected = object()
        self.mock("running",side_effect=[a.Refused("wrong-process"),
                                         a.Refused("wrong-listener"),expected])
        self.assertIs(a.wait_for_service(self.root),expected)

    def test_persistent_wrong_process_never_receives_credentials(self):
        self.mock("running",side_effect=a.Refused("wrong-process"))
        request=self.mock("request")
        with patch.object(a.time,"monotonic",side_effect=[0,21]):
            with self.assertRaisesRegex(a.Refused,"wrong-process"):
                a.wait_for_service(self.root)
        request.assert_not_called()

    def test_linux_process_and_listener_identity(self):
        proc = self.parent / "proc"
        pid = proc / "1234"
        (pid / "net").mkdir(parents=True)
        (pid / "fd").mkdir()
        (pid / "cwd").symlink_to(self.root)
        (pid / "exe").symlink_to(Path(NODE).resolve())
        (pid / "cmdline").write_bytes(f"node\0{a.ENTRY}\0".encode())
        (pid / "environ").write_bytes(
            f"PORT=8790\0CONSOLE_API_TOKEN={SECRET}\0HEALING_DATA_DIR=/state\0".encode())
        (pid / "net/tcp").write_text(
            f"header\n 0: 0100007F:{a.PORT:04X} 00000000:0000 0A 0 0 0 0 0 555\n")
        self.mock("main_pid", return_value=1234)
        self.mock("PROC", new=proc)
        with self.assertRaisesRegex(a.Refused, "wrong-listener"):
            a.running(self.root)
        (pid / "fd/4").symlink_to("socket:[555]")
        runtime = a.running(self.root)
        self.assertEqual(runtime.token, SECRET)
        self.assertNotIn(SECRET, repr(runtime))
        self.assertEqual(runtime.data, Path("/state"))

    def test_systemctl_scope(self):
        with patch.object(subprocess, "run") as run:
            run.return_value.stdout = "123\n"
            self.assertEqual(a.main_pid(), 123)
            a.systemctl("stop")
            a.systemctl("start")
        self.assertEqual([call.args[0] for call in run.call_args_list], [
            ["systemctl", "show", "--property=MainPID", "--value", "healing-hub.service"],
            ["systemctl", "stop", "healing-hub.service"],
            ["systemctl", "start", "healing-hub.service"],
        ])

    def test_git_archive(self):
        files = a.unpack(self.bundle, self.release, self.root)
        self.assertIn(a.ENTRY, files)
        self.assertEqual((self.root / a.ENTRY).read_bytes(), git("show", f"HEAD:{a.ENTRY}"))

    def test_identity(self):
        for key in ("sha", "sha256"):
            with self.subTest(key), self.assertRaises(a.Refused):
                a.unpack(self.bundle, {**self.release, key: "0" * len(self.release[key])}, self.root)
        linked = self.parent / "linked"
        os.link(self.bundle, linked)
        with self.assertRaisesRegex(a.Refused, "unsafe-file"):
            a.unpack(self.bundle, self.release, self.root)

    def test_bad_members(self):
        for name, kind in (("../outside", tarfile.REGTYPE), ("/tmp/foreign", tarfile.REGTYPE),
                           ("apps/healing-hub/src/../../escape", tarfile.REGTYPE),
                           ("configs/healing-config.json", tarfile.REGTYPE),
                           ("apps/console/public/.env", tarfile.REGTYPE),
                           ("apps/console/public/alias", tarfile.SYMTYPE),
                           ("apps/console/public/link", tarfile.LNKTYPE),
                           ("apps/console/public/pipe", tarfile.FIFOTYPE),
                           ("packages/framework/src/dev", tarfile.CHRTYPE),
                           ("apps/console/public/dup", tarfile.REGTYPE)):
            with self.subTest(name):
                with tarfile.open(self.bundle, "w:gz", pax_headers={"comment": self.sha}) as tar:
                    member = tarfile.TarInfo(name)
                    member.type = kind
                    if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
                        member.linkname = "../outside"
                    tar.addfile(member)
                    if name.endswith("dup"):
                        tar.addfile(member)
                digest = hashlib.sha256(self.bundle.read_bytes()).hexdigest()
                with self.assertRaisesRegex(a.Refused, "archive-(path|file|metadata)"):
                    a.unpack(self.bundle, {**self.release, "sha256": digest}, self.root)
                self.assertFalse((self.parent / "outside").exists())

    def test_cli_redaction(self):
        activate = self.mock("activate", side_effect=OSError(SECRET))
        args = ["--bundle", str(self.bundle), "--sha", self.sha, "--tree", self.tree,
                "--digest", self.release["sha256"]]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(a.main(args), 1)
            self.assertEqual(a.main(args[:-1] + [SECRET]), 1)
        self.assertNotIn(SECRET, out.getvalue())
        activate.assert_called_once_with(self.bundle, self.release)


class Interruption(Fixture):
    """Use a separate process for SIGKILL, keeping the fake unit state on disk."""

    def setUp(self):
        super().setUp()
        shutil.copy(a.__file__, self.parent / "activate.py")
        for name in ("capacity.py", "capacity.json"):
            shutil.copy(Path(a.__file__).with_name(name), self.parent / name)
        self.up = self.parent / "up"
        self.up.touch()
        self.events = self.parent / "events"
        self.events.touch()
        self.data = self.parent / "state"
        self.data.mkdir()
        self.primary = self.data / a.STATE
        self.primary.write_text(json.dumps({"revision": 1, "tasks": []}))
        self.manifest = self.root / a.MANIFEST
        self.manifest.write_text(json.dumps({"sha": "a" * 40}))
        (self.root / "configs").mkdir()
        self.original = self.root.stat().st_ino
        self.args = ["--bundle", str(self.bundle), "--sha", self.sha, "--tree", self.tree,
                     "--digest", self.release["sha256"]]
        (self.parent / "release.py").write_text("""
import sys, json
from pathlib import Path
assert sys.argv[1:] == ['--assert-target', %r]
with Path('events').open('a') as out: print('gate',file=out)
print('sensitive-child-output')
if Path('refuse').exists(): sys.exit(1)
v={'revision':2,'tasks':[]}
if Path('heartbeat').exists():
    n=Path('events').read_text().count('gate')
    v.update(revision=n+1,workers=[{'workerId':'w','lastSeenAt':'2026-12-26T12:00:0'+str(n)+'Z'}])
    if n==2 and Path('alter').exists(): v['workers'][0]['workerId']='different'
Path('state/console-state.json').write_text(json.dumps(v))
""" % self.sha)

    def invoke(self, *args, point="", code=0):
        script = """
import json, os, signal, sys
from pathlib import Path
import activate as a
work = Path.cwd()
a.ROOT = work / 'hub'
state = work / 'state'
up = work / 'up'
point = sys.argv[1]
def crash(where):
    if point == where:
        os.kill(os.getpid(), signal.SIGKILL)
def action(name):
    assert name in ('start','stop')
    with open('events','a') as log: print(name, file=log)
    up.touch() if name=='start' else up.unlink()
    crash(name)
def snapshot(*args):
    if point == 'unhealthy' and (a.ROOT / a.ENTRY).exists():
        raise a.Refused('http')
    value = json.loads((state/a.STATE).read_text())
    return dict(value, project={'id':'local'}, safety={'protectedPaths':['x']},
                configSource='example', rulesSource='example', configRevisions={},
                rulesVersion=1,rules=[],monitoring={},triggers=[])
def probe(*args):
    with open('events','a') as log: print('probe', file=log)
    if point=='advance': Path('refuse').touch()
    if point=='poll':
        (state/a.STATE).write_text(json.dumps({'revision':3,'tasks':[]}))
    return snapshot(), ['x']
if sys.platform == 'darwin':
    import ctypes
    def swap(left, right):
        assert ctypes.CDLL(None).renamex_np(os.fsencode(left),os.fsencode(right),2)==0
else:
    swap = a.exchange
def exchange(left,right):
    swap(left,right)
    crash('swap')
a.systemctl = action
a.main_pid = lambda: 42 if up.exists() else 0
a.running = lambda root: a.Runtime(42,Path('/node'),state,'synthetic-private-token',{})
if point == 'stalled':
    def stalled(root):
        if (root/a.ENTRY).exists(): raise a.Refused('wrong-listener')
        return a.running(root)
    a.inspect_process = a.running
    a.wait_for_service = stalled
a.health = snapshot
a.preflight = probe
a.exchange = exchange
activate = a.activate
a.activate = lambda b, r, **kw: activate(b, r, root=a.ROOT, **kw)
sys.exit(a.main(sys.argv[2:]))
"""
        result = subprocess.run([sys.executable, "-B", "-c", script, point, *args],
                                cwd=self.parent, env={}, capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, code, result.stderr + result.stdout)
        self.assertNotIn("sensitive-child-output", result.stdout + result.stderr)
        self.assertNotIn("synthetic-private-token", result.stdout + result.stderr)
        if code >= 0:
            return json.loads(result.stdout)

    def kill(self, point):
        self.invoke(*self.args, point=point, code=-signal.SIGKILL)

    def test_kill_after_stop(self):
        self.kill("stop")
        self.assertFalse(self.up.exists())
        journal = (self.parent / a.JOURNAL).read_text()
        self.assertNotIn("synthetic-private-token", journal)
        self.assertEqual(json.loads(journal)["phase"], "stopping")
        self.assertEqual(self.invoke(*self.args, code=1)["reason"], "recovery-required")
        self.assertEqual(self.invoke("--recover")["sha"], "a" * 40)
        self.assertFalse((self.parent / a.JOURNAL).exists())
        self.assertTrue(self.up.exists())
        self.assertEqual(self.root.stat().st_ino, self.original)
        self.assertEqual(self.events.read_text().splitlines(), ["probe", "stop", "start"])
        self.up.unlink()
        self.invoke("--recover")
        self.assertFalse(self.up.exists())

    def test_kill_after_exchange_preserves_writes(self):
        self.kill("swap")
        self.assertNotEqual(self.root.stat().st_ino, self.original)
        self.primary.write_text('{"revision":9,"tasks":[]}')
        self.invoke("--recover")
        self.assertEqual(self.root.stat().st_ino, self.original)
        self.assertEqual(self.primary.read_text(), '{"revision":9,"tasks":[]}')
        self.assertEqual(self.events.read_text().splitlines(), ["probe", "stop", "start"])

    def test_kill_during_recovery(self):
        self.kill("swap")
        self.invoke("--recover", point="swap", code=-signal.SIGKILL)
        self.assertEqual(self.root.stat().st_ino, self.original)
        self.assertFalse(self.up.exists())
        self.invoke("--recover")
        self.assertTrue(self.up.exists())
        self.assertEqual(self.events.read_text().splitlines(), ["probe", "stop", "start"])

    def test_kill_after_start_healthy_untouched(self):
        self.kill("start")
        inode = self.root.stat().st_ino
        self.invoke("--recover")
        self.assertEqual(self.root.stat().st_ino, inode)
        self.assertEqual(self.events.read_text().splitlines(), ["probe", "stop", "start"])

    def test_kill_after_start_unhealthy(self):
        self.kill("start")
        self.invoke("--recover", point="unhealthy")
        self.assertEqual(self.root.stat().st_ino, self.original)
        self.assertEqual(self.events.read_text().splitlines(), ["probe", "stop", "start", "stop", "start"])

    def test_unrelated_stop_or_directory(self):
        self.up.unlink()
        self.invoke("--recover")
        self.assertFalse(self.up.exists())
        self.up.touch()
        self.kill("stop")
        self.root.rename(self.parent / "elsewhere")
        self.root.mkdir()
        self.manifest.write_text(json.dumps({"sha": "a" * 40}))
        self.invoke("--recover", code=1)
        self.assertFalse(self.up.exists())

    def test_gate_precedes_snapshot(self):
        self.invoke(*self.args, "--production-gate")
        self.assertEqual(self.events.read_text().splitlines(), ["gate", "probe", "gate", "stop", "start"])
        self.assertEqual(json.loads(self.primary.read_text())["revision"], 2)

    def test_gate_heartbeat_backs_up_fresh_verified_snapshot(self):
        (self.parent/"heartbeat").touch()
        out = self.invoke(*self.args,"--production-gate")
        self.assertEqual((self.parent/out["backup"]/"data"/a.STATE).read_bytes(), self.primary.read_bytes())
        self.assertEqual(json.loads(self.primary.read_text())["revision"],3)

    def test_gate_heartbeat_cannot_change_identity(self):
        (self.parent/"heartbeat").touch()
        (self.parent/"alter").touch()
        result = self.invoke(*self.args,"--production-gate",code=1)
        self.assertEqual(result["reason"],"live-drift")
        self.assertNotIn("stop",self.events.read_text().splitlines())

    def test_change_during_preflight_is_rejected(self):
        result = self.invoke(*self.args, "--production-gate", point="advance", code=1)
        self.assertEqual(result["reason"], "production-gate")
        self.assertNotIn("stop",self.events.read_text().splitlines())

    def test_recover_stalled_owned_candidate(self):
        self.kill("start")
        self.invoke("--recover", point="stalled")
        self.assertEqual(self.root.stat().st_ino,self.original)
        self.assertTrue(self.up.exists())

    def test_gate_does_not_mask_later_poll(self):
        result = self.invoke(*self.args, "--production-gate", point="poll", code=1)
        self.assertEqual(result["reason"], "state-mismatch")
        self.assertEqual(self.events.read_text().splitlines(), ["gate", "probe"])
        self.assertTrue(self.up.exists())

    def test_gate_failure(self):
        (self.parent / "refuse").touch()
        self.invoke(*self.args, "--production-gate", code=1)
        self.assertEqual(self.events.read_text().splitlines(), ["gate"])
        self.assertTrue(self.up.exists())
        self.assertEqual(self.root.stat().st_ino, self.original)


class Switch(Fixture):
    def setUp(self):
        super().setUp()
        a.unpack(self.bundle, self.release, self.root)
        self.manifest = self.root / a.MANIFEST
        self.old = {"sha": "1" * 40, "tree": "2" * 40, "sha256": "3" * 64}
        self.manifest.write_text(json.dumps(self.old))
        self.config = self.root / "configs/healing-config.json"
        original = json.loads(self.config.with_suffix(".example.json").read_text())
        original["project"]["id"] = "isolated"
        original["project"]["repo"] = "local/hub"
        self.config.write_text(json.dumps(original))
        self.config.chmod(0o640)
        self.config.parent.chmod(0o750)
        self.data = self.parent / "state"
        self.data.mkdir()
        self.primary = self.data / a.STATE
        self.actions = []
        self.proc = None
        self.after_stop = self.after_start = lambda: None
        self.addCleanup(self.stop)
        self.start()
        self.assertEqual(a.health(self.root, a.PORT, SECRET)["project"]["id"], "isolated")
        self.mock("systemctl", side_effect=self.systemctl)
        self.mock("main_pid", side_effect=lambda: self.proc.pid if self.proc else 0)
        self.mock("running", side_effect=self.runtime)
        if sys.platform == "darwin":
            self.mock("exchange", side_effect=darwin_exchange)

    def start(self):
        self.assertIsNone(self.proc)
        env = {"HEALING_DATA_DIR": str(self.data), "CONSOLE_API_TOKEN": SECRET,
               "HUB_ADVANCED_ENABLED": "1", "HOST": "127.0.0.1", "PORT": "0"}
        self.proc = subprocess.Popen([NODE, a.ENTRY], cwd=self.root, env=env, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, text=True)
        self.assertTrue(select.select([self.proc.stdout], [], [], 8)[0])
        url = self.proc.stdout.readline().strip()
        self.assertIn("127.0.0.1:", url)
        self.mock("PORT", new=int(url.rsplit(":", 1)[1]))

    def stop(self):
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=8)
            finally:
                if self.proc.poll() is None:
                    self.proc.kill()
                    self.proc.wait()
                self.proc.stdout.close()
                self.proc = None

    def systemctl(self, action):
        self.actions.append(action)
        if action == "stop":
            self.stop()
            self.after_stop()
        else:
            self.assertEqual(action, "start")
            self.start()
            self.after_start()

    def runtime(self, root):
        self.assertEqual(root, self.root)
        return a.Runtime(self.proc.pid, Path(NODE), self.data, SECRET,
                         {"HUB_ADVANCED_ENABLED": "1"})

    def run_switch(self):
        return a.activate(self.bundle, self.release, self.root)

    def test_success_and_idempotence(self):
        extra = self.data / "unrelated"
        extra.write_text("not a store")
        example = self.root / "configs/old.example.json"
        example.write_text("obsolete")
        old_inode = self.root.stat().st_ino
        before = self.primary.read_bytes()
        status, name = self.run_switch()
        self.assertEqual(status, "activated")
        saved = self.parent / name
        self.assertEqual((saved / "runtime").stat().st_ino, old_inode)
        self.assertEqual((saved / "data" / a.STATE).read_bytes(), before)
        self.assertFalse((saved / "data" / a.LOCK).exists())
        self.assertFalse((saved / "data" / extra.name).exists())
        self.assertTrue(extra.exists())
        self.assertEqual(self.primary.read_bytes(), before)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o640)
        self.assertEqual(self.config.parent.stat().st_mode & 0o777, 0o750)
        self.assertFalse(example.exists())
        self.assertEqual(json.loads(self.manifest.read_text()), self.release)
        self.assertEqual(self.run_switch(), ("unchanged", None))
        self.assertEqual(self.actions, ["stop", "start"])
        (self.root / a.ENTRY).write_text("changed")
        with self.assertRaisesRegex(a.Refused, "runtime-drift"):
            self.run_switch()
        self.assertEqual(self.actions, ["stop", "start"])

    def test_trace_quality_is_in_backup(self):
        store = self.data / "trace-quality"
        store.mkdir(exist_ok=True)
        (store / a.STATE).write_bytes(b'{"runs":[]}')
        (store / a.MARKER).touch()
        copy = self.parent / "backup"
        a.inventory(self.data, dest=copy, pid=self.proc.pid)
        self.assertEqual((copy / "trace-quality" / a.STATE).read_bytes(), b'{"runs":[]}')
        self.assertTrue((copy / "trace-quality" / a.MARKER).is_file())
        (store / a.STATE).unlink()
        with self.assertRaisesRegex(a.Refused, "state-marker"):
            a.state_identity(self.data)

    def test_preflight_is_offline_read_only(self):
        data = self.parent / "probe"
        a.inventory(self.data, dest=data, pid=self.proc.pid)
        before = (data / a.STATE).read_bytes()
        real_health = a.health

        def attempt(root, port, token, probe):
            conn = a.http.client.HTTPConnection(a.HOST, port, timeout=3)
            with contextlib.closing(conn):
                conn.request("POST", "/api/healing/worker/claim", "{}",
                             {"X-Probe": probe, "Authorization": "Bearer " + token})
                self.assertEqual(conn.getresponse().status, 403)
            return real_health(root, port, token, probe)

        with patch.object(a, "health", side_effect=attempt):
            snap, _ = a.preflight(self.root, data, self.runtime(self.root))
        self.assertEqual(snap["configSource"], "configured")
        self.assertEqual(snap["project"]["id"], "isolated")
        self.assertEqual((data / a.STATE).read_bytes(), before)
        self.assertFalse((data / "advanced" / a.STATE).exists())
        self.assertEqual(self.actions, [])

    def test_rejects_broken_entry_script(self):
        data = self.parent / "probe"
        a.inventory(self.data, dest=data, pid=self.proc.pid)
        (self.root / a.PUBLIC / "v20/app/muse-main.js").write_text("const = broken")
        with self.assertRaisesRegex(a.Refused, "syntax"):
            a.preflight(self.root, data, self.runtime(self.root))
        self.assertEqual(self.actions, [])

    def test_config_projection_drift(self):
        health = a.health

        def drift(root, port, token, probe=""):
            result = health(root, port, token, probe)
            if probe:
                result["rules"] = []
            return result

        self.mock("health", side_effect=drift)
        with self.assertRaisesRegex(a.Refused, "incompatible-snapshot"):
            self.run_switch()
        self.assertEqual(self.actions, [])

    def test_cannot_initialize_policy_on_snapshot(self):
        value = json.loads(self.primary.read_bytes())
        value["pathPolicies"] = []
        self.primary.write_text(json.dumps(value))
        before = self.primary.read_bytes()
        with self.assertRaises(a.Refused):
            self.run_switch()
        self.assertEqual(self.primary.read_bytes(), before)
        self.assertEqual(self.actions, [])

    def test_mismatched_revision(self):
        value = json.loads(self.primary.read_bytes())
        value["revision"] += 1
        self.primary.write_text(json.dumps(value))
        with self.assertRaisesRegex(a.Refused, "state-mismatch"):
            self.run_switch()
        self.assertEqual(self.actions, [])

    def test_start_failure(self):
        def unavailable():
            if len(self.actions) == 2:
                raise subprocess.CalledProcessError(1, "start")
        self.after_start = unavailable
        with self.assertRaisesRegex(a.Refused, "rolled-back"):
            self.run_switch()
        self.assertEqual(self.actions, ["stop", "start", "stop", "start"])
        self.assertEqual(json.loads(self.manifest.read_text()), self.old)

    def test_recovery_failure_retains_both_trees(self):
        def unavailable():
            raise subprocess.CalledProcessError(1, "start")
        self.after_start = unavailable
        with self.assertRaisesRegex(a.Refused, "recovery-required") as error:
            self.run_switch()
        self.assertEqual(json.loads(self.manifest.read_text()), self.old)
        saved = self.parent / error.exception.args[1]
        self.assertEqual(json.loads((saved / "runtime" / a.MANIFEST).read_text()), self.release)
        self.assertTrue((saved / "data" / a.STATE).exists())

    def test_active_leases(self):
        initial = self.primary.read_bytes()
        self.primary.write_text(json.dumps({"tasks": [{"lease": {"id": "busy"}}]}))
        with self.assertRaisesRegex(a.Refused, "worker-lease"):
            self.run_switch()
        self.primary.write_bytes(initial)
        advanced = self.data / "advanced"
        advanced.mkdir(exist_ok=True)
        (advanced / a.MARKER).touch()
        (advanced / a.STATE).write_text(json.dumps({"jobs": [{"state": "running"}]}))
        with self.assertRaisesRegex(a.Refused, "runner-lease"):
            self.run_switch()
        self.assertEqual(self.actions, [])

    def test_hardlink_and_symlink(self):
        external = self.parent / "external"
        external.write_text(SECRET)
        for target in (self.config.parent / "alias", self.data / "advanced" / a.STATE):
            target.parent.mkdir(exist_ok=True)
            os.link(external, target)
            with self.assertRaises(a.Refused):
                self.run_switch()
            target.unlink()
            target.symlink_to(external)
            with self.assertRaises(a.Refused):
                self.run_switch()
            target.unlink()
        self.assertEqual(self.actions, [])

    def test_marker_and_incompatible_copy(self):
        self.primary.write_text("{}")
        with self.assertRaises((a.Refused, KeyError)):
            self.run_switch()
        self.primary.unlink()
        with self.assertRaisesRegex(a.Refused, "state-marker"):
            self.run_switch()
        self.assertEqual(self.actions, [])

    def test_legacy_stores_and_protected_paths(self):
        self.stop()
        legacy = "2727b074706229f93511cd683bd12c4acdd1351a"
        old_bundle = self.parent / "old.tgz"
        old_bundle.write_bytes(git("archive", "--format=tar.gz", legacy, "--",
                                   *a.TREES, *sorted(a.EXAMPLES)))
        self.root.rename(self.parent / "fixture")
        self.root.mkdir()
        self.old = dict(sha=legacy, tree=git("rev-parse", legacy + "^{tree}").decode().strip(),
                        sha256=hashlib.sha256(old_bundle.read_bytes()).hexdigest())
        a.unpack(old_bundle, self.old, self.root)
        self.manifest.write_text(json.dumps(self.old))
        shutil.copy(self.parent / "fixture/configs/healing-config.json", self.config)
        # Pin the legacy user's rules; example defaults may change between releases.
        shutil.copy(self.root / "configs/healing-rules.example.json",
                    self.root / "configs/healing-rules.json")
        self.data.rename(self.parent / "fixture-state")
        subprocess.run([NODE, "--input-type=module", "-e", """
            import { createHealingService } from './apps/healing-hub/src/console-service.mjs';
            const hub = createHealingService({dataDir:process.env.HEALING_DATA_DIR});
            const {taskId} = await hub.trigger({title:'old',type:'lint-error',priority:'high'}, 'local');
            await hub.advanced.recordKnowledge(await hub.advancedProject(),taskId,'fixture',
              {digest:'0'.repeat(64),omitted:0,items:[]});
            await hub.close();
        """], check=True, cwd=self.root, env={"HEALING_DATA_DIR": str(self.data),
                                              "HUB_ADVANCED_ENABLED": "1"})
        self.start()
        old = a.health(self.root, a.PORT, SECRET)
        self.assertNotIn("package-lock.json", old["safety"]["protectedPaths"])
        stores = (self.data, self.data / "advanced")
        initial = [(folder / a.STATE).read_bytes() for folder in stores]

        def check_untouched():
            for folder, body in zip(stores, initial):
                self.assertFalse((folder / a.MARKER).exists())
                self.assertEqual((folder / a.STATE).read_bytes(), body)

        check_untouched()
        self.after_stop = check_untouched
        status, name = self.run_switch()
        self.assertEqual(status, "activated")
        saved = self.parent / name / "data"
        for folder, body in zip(stores, initial):
            backup = saved / folder.relative_to(self.data)
            self.assertFalse((backup / a.MARKER).exists())
            self.assertEqual((backup / a.STATE).read_bytes(), body)
        new = a.health(self.root, a.PORT, SECRET)
        self.assertEqual(a.task_keys(new["tasks"]), a.task_keys(old["tasks"]))
        self.assertIn("package-lock.json", new["safety"]["protectedPaths"])
        self.assertTrue(set(old["safety"]["protectedPaths"]) <= set(new["safety"]["protectedPaths"]))

    def test_safety_regressions(self):
        health = a.health
        for change in ("drop", "extra", "limit", "missing"):
            def drift(root, port, token, probe=""):
                snap = health(root, port, token, probe)
                if probe:
                    safety = snap["safety"]
                    if change == "drop":
                        safety["protectedPaths"].remove("deploy/")
                    elif change == "extra":
                        safety["protectedPaths"].append("unexpected/")
                    elif change == "limit":
                        safety["maxFilesPerFix"] += 1
                    else:
                        del safety["requiredChecks"]
                return snap
            with self.subTest(change), patch.object(a, "health", side_effect=drift):
                with self.assertRaisesRegex(a.Refused, "incompatible-snapshot"):
                    self.run_switch()
                self.assertEqual(self.actions, [])

    def test_drift_after_stop(self):
        def drift():
            self.primary.write_bytes(self.primary.read_bytes() + b" ")
        self.after_stop = drift
        with self.assertRaisesRegex(a.Refused, "rolled-back"):
            self.run_switch()
        self.assertEqual(self.actions, ["stop", "start"])
        self.assertEqual(json.loads(self.manifest.read_text()), self.old)
        self.assertTrue(self.primary.read_bytes().endswith(b" "))

    def test_unhealthy_preserves_new_write(self):
        replies = []

        def write_then_break():
            if len(self.actions) == 2:
                conn = a.http.client.HTTPConnection(a.HOST, a.PORT, timeout=3)
                with contextlib.closing(conn):
                    conn.request("PATCH", "/api/healing/rules/lint-auto-fix",
                                 json.dumps({"enabled": False, "expectedRevision": before}),
                                 {"Content-Type": "application/json", "Authorization": "Bearer " + SECRET})
                    replies.append(conn.getresponse().status)
                (self.root / a.PUBLIC / "v20/app/muse-main.js").write_bytes(b"")
        before = json.loads(self.primary.read_bytes())["revision"]
        self.after_start = write_then_break
        with self.assertRaisesRegex(a.Refused, "rolled-back"):
            self.run_switch()
        self.assertEqual(self.actions, ["stop", "start", "stop", "start"])
        self.assertEqual(json.loads(self.manifest.read_text()), self.old)
        self.assertEqual(replies, [200])
        self.assertEqual(json.loads(self.primary.read_bytes())["revision"], before + 1)
        rules = a.health(self.root, a.PORT, SECRET)["rules"]
        self.assertFalse(next(r for r in rules if r["id"] == "lint-auto-fix")["enabled"])

    def test_exchange_failure(self):
        self.mock("exchange", side_effect=OSError("atomic swap failed"))
        with self.assertRaisesRegex(a.Refused, "rolled-back"):
            self.run_switch()
        self.assertEqual(self.actions, ["stop", "start"])
        self.assertEqual(json.loads(self.manifest.read_text()), self.old)


if __name__ == "__main__":
    unittest.main()
