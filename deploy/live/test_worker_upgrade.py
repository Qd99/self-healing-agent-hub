"""Offline regression. Run python3 -B deploy/live/test_worker_upgrade.py from the checkout."""
from contextlib import redirect_stderr, redirect_stdout
import ctypes
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import worker_upgrade as worker

REPO = Path(__file__).resolve().parents[2]
OLD = "2727b074706229f93511cd683bd12c4acdd1351a"
SECRET = "fake-credential-never-print"
REAL_RUN = subprocess.run


def git_archive(commit):
    return subprocess.check_output(
        ["git", "archive", "--format=tar.gz", commit, *worker.TREES],
        cwd=REPO, env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
    )


def write(path, value):
    path.write_text(json.dumps(value))
    path.chmod(0o600)


def mac_exchange(left, right):
    # Darwin's atomic RENAME_SWAP instead of the Linux renameat2 syscall.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renamex_np(os.fsencode(left), os.fsencode(right), 2):
        raise OSError(ctypes.get_errno(), "renamex_np")


class LegacyIdentity(unittest.TestCase):
    # worker-identity.log, ordered as Worker / framework / contract.
    app = "cdc37a330b2e14e35ebbda73999701211beba52d"
    framework = "eef67914cfe647d0d4924aaa4ec257010e4619d1"
    contract = "60305d7a1bbb4f00b99c06b9f4a2f6cf03c19ea6"

    def test_verified_120_triple(self):
        worker.verify_legacy(self.app, self.framework, self.contract)

    def test_no_cross_product(self):
        for triple in (
            (self.app, "d391b3c10cbd6a2165656c069d89cf1c1e499d23", self.contract),
            (self.app, "5f7dbb2516976f58d425fd5dfa723954f3fa128f", self.contract),
            ("938ffe181702e18e34a2ebbf0afc34fd8b593d30", self.framework, self.contract),
            (self.app, self.framework, "0" * 40),
            ("0" * 40, self.framework, self.contract),
        ):
            with self.subTest(triple=triple), self.assertRaisesRegex(worker.Refused, "^E_SOURCE$"):
                worker.verify_legacy(*triple)


class Migration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.old = git_archive(OLD)
        cls.target = git_archive(worker.TARGET)
        cls.node = Path(shutil.which("node")).resolve()
        cls.version = subprocess.check_output([cls.node, "-v"], text=True).strip()

    def replace(self, obj, name, value):
        mocked = patch.object(obj, name, value)
        mocked.start()
        self.addCleanup(mocked.stop)

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base / "worker/source"
        self.root.mkdir(parents=True)
        self.root.parent.chmod(0o755)
        self.root.chmod(0o750)
        with tarfile.open(fileobj=io.BytesIO(self.old)) as archive:
            for member in archive:
                if member.isfile():
                    path = self.root / member.name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(archive.extractfile(member).read())
                    path.chmod(0o640)
        self.bundle = self.base / "worker.tgz"
        self.bundle.write_bytes(self.target)
        self.config = self.base / "etc/worker.json"
        self.config.parent.mkdir()
        self.cfg = json.loads((REPO / "configs/healing-worker.example.json").read_text())
        self.cfg["dataDir"] = "../data"
        self.cfg["repository"]["localPath"] = "../repo"
        self.cfg["model"]["tokenEnv"] = "CUSTOM_TOKEN"
        write(self.config, self.cfg)
        (self.base / "repo").mkdir()
        self.data = self.base / "data"
        self.data.mkdir(mode=0o700)
        self.journal = self.data / "journal.json"
        self.lock = self.data / "worker.lock"
        self.identity = dict(workerId=self.cfg["workerId"], engineId="fast",
                             repo=self.cfg["repository"]["fullName"], branch="main")
        self.task_id = "1ad00dce-e4f5-4e2c-9879-53b520b3de42"
        task = {"id": self.task_id, "payload": {"repo": self.identity["repo"], "branch": "main"}}
        self.done = dict(state="done", resourceVersion=1, resources=None, known={},
                         claim=dict(lease=dict(id="lease", phase="diagnose"), task=dict(task=task)))
        self.records = {"__identity__": self.identity, self.task_id: self.done}
        write(self.journal, dict(version=1, records=self.records))
        self.proc = self.base / "proc"
        self.proc.mkdir()
        self.actions = []
        self.probes = []
        self.pid = self.serial = 1000
        self.start_process()
        self.replace(worker, "PROC", self.proc)
        self.replace(worker, "ROOT", self.root)
        self.replace(worker, "NODE", self.version)
        self.replace(worker.subprocess, "run", self.command)
        self.replace(worker.time, "sleep", lambda _: None)
        if sys.platform == "darwin":
            self.replace(worker, "exchange", mac_exchange)

    def start_process(self):
        self.serial += 1
        self.pid = self.serial
        self.process = self.proc / str(self.pid)
        self.process.mkdir()
        (self.process / "exe").symlink_to(self.node)
        (self.process / "cwd").symlink_to(self.root)
        command = [str(self.node), worker.ENTRY, "--config", str(self.config), ""]
        (self.process / "cmdline").write_text("\0".join(command))
        tokens = ["HEALING_WORKER_TOKEN", "CUSTOM_TOKEN", "HEALING_GITHUB_WRITE_TOKEN"]
        (self.process / "environ").write_text(
            "".join(key + "=" + SECRET + "\0" for key in tokens) + "UNRELATED=ignore\0"
        )
        write(self.lock, dict(host=os.uname().nodename, pid=self.pid, id=self.task_id))

    def command(self, argv, **options):
        if argv[0] == "/usr/bin/systemctl":
            self.assertEqual(argv[-1], "healing-worker.service")
            action = argv[1]
            if action == "show":
                values = dict(Id=worker.UNIT, LoadState="loaded", WorkingDirectory=self.root,
                              NeedDaemonReload="no", NRestarts=0, MainPID=self.pid,
                              ActiveState="active" if self.pid else "inactive",
                              SubState="running" if self.pid else "dead")
                return subprocess.CompletedProcess(argv, 0, "\n".join(f"{k}={v}" for k, v in values.items()))
            self.actions.append(action)
            if action == "stop":
                self.pid = 0
                self.lock.unlink(missing_ok=True)
            elif action == "start":
                self.start_process()
            else:
                self.fail("unexpected systemctl command")
            return subprocess.CompletedProcess(argv, 0, "")
        self.assertEqual(argv[0], str(self.node))
        self.assertIn(argv[1:], [["--version"], [worker.ENTRY, "--config", str(self.config), "--check-config"]])
        self.assertEqual(set(options["env"]), {"HEALING_WORKER_TOKEN", "HEALING_GITHUB_WRITE_TOKEN", "CUSTOM_TOKEN"})
        self.assertEqual(options["cwd"].parent.parent, self.root.parent)
        self.assertNotEqual(options["cwd"], self.root)
        self.probes.append(argv[1:])
        return REAL_RUN(argv, **options)

    def invoke(self, apply=False, error=None, args=None):
        argv = ["--bundle", str(self.bundle), "--sha", worker.TARGET,
                "--digest", hashlib.sha256(self.bundle.read_bytes()).hexdigest()] if args is None else args
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            status = worker.main(argv + (["--apply"] if apply else []))
        if error:
            self.assertEqual((status, out.getvalue()), (1, ""))
            self.assertRegex(err.getvalue(), r"^E_[A-Z_]+\n\Z")
            if error is not True:
                self.assertEqual(err.getvalue(), error + "\n")
        else:
            self.assertEqual((status, err.getvalue()), (0, ""))
        return out.getvalue().strip()

    def protected(self):
        return [(p.stat().st_ino, p.stat().st_mode, p.read_bytes())
                for p in (self.config, self.journal, self.process / "environ")]

    def test_dry_run_real_check_config(self):
        before = self.protected(), worker.inventory(self.root)
        self.assertEqual(self.invoke(), "DRY_RUN_OK")
        self.assertIn("--check-config", self.probes[-1])
        self.assertEqual((self.protected(), worker.inventory(self.root)), before)
        self.assertEqual(list(self.root.parent.iterdir()), [self.root])
        self.assertEqual(self.actions, [])

    def test_apply_backup_exact_allowlist_permissions_and_repeat(self):
        old = worker.inventory(self.root)
        saved = self.protected()[:2]
        result = self.invoke(True)
        self.assertTrue(result.startswith("APPLIED .worker-backup-"))
        backup = self.root.parent / result.split()[1] / "source"
        self.assertEqual(worker.inventory(backup), old)
        self.assertEqual(self.protected()[:2], saved)
        self.assertEqual(self.root.stat().st_mode, backup.stat().st_mode)
        self.assertEqual((self.root / worker.ENTRY).stat().st_mode, (backup / worker.ENTRY).stat().st_mode)
        with tarfile.open(fileobj=io.BytesIO(self.target)) as archive:
            expected = {m.name: archive.extractfile(m).read() for m in archive if m.isfile()}
        self.assertEqual({str(p.relative_to(self.root)): p.read_bytes()
                          for p in self.root.rglob("*") if p.is_file()}, expected)
        self.assertEqual(len(expected), 25)
        self.assertEqual(self.invoke(True), "UNCHANGED")
        self.assertEqual(self.actions, ["stop", "start"])

    def test_claim_compatibility_without_contacting_hub(self):
        script = """
          import { createWorkerRuntime } from "./apps/healing-worker/src/runtime.mjs";
          const config = {workerId: "w", engineId: "fast", repository: {fullName: "a/b", branch: "main"},
            publish: {enabled: false}, checks: {image:"local", commands:{test:["true"]}}};
          const journal = {get(){}, put(){}, list(){return []}, close(){}};
          const client = {claim(body){console.log(JSON.stringify(body)); return {}}};
          const runtime = createWorkerRuntime(config, {journal, client});
          await runtime.runOnce();
          await runtime.close();
        """
        for upgraded in (False, True):
            if upgraded:
                self.invoke(True)
            result = REAL_RUN([self.node, "--input-type=module", "-e", script], cwd=self.root,
                              env={}, capture_output=True, check=True, timeout=10)
            claim = json.loads(result.stdout)
            self.assertEqual(claim["phases"], ["diagnose"])
            self.assertEqual(claim.get("triageVersion"), 1 if upgraded else None)
            self.assertEqual(claim.get("repairPolicyVersion"), 1 if upgraded else None)

    def test_arguments_and_digest_do_not_leak(self):
        for args in (["--bad", SECRET], ["--bundle", SECRET, "--sha", worker.TARGET, "--digest", "0"*64],
                     ["--bundle", str(self.bundle), "--sha", "f"*40, "--digest", "0"*64],
                     ["--bundle", str(self.bundle), "--sha", worker.TARGET, "--digest", "0"*64, "--app"]):
            self.invoke(error="E_ARGUMENT", args=args)
        self.invoke(error="E_DIGEST", args=["--bundle", str(self.bundle), "--sha", worker.TARGET,
                                            "--digest", "0"*64])
        self.assertEqual(self.probes + self.actions, [])

    def test_repacked_archive_does_not_execute(self):
        for name, kind in (("../../escape", tarfile.REGTYPE), ("configs/local", tarfile.REGTYPE),
                           (worker.ENTRY, tarfile.SYMTYPE), (worker.ENTRY, tarfile.LNKTYPE),
                           (worker.ENTRY, tarfile.FIFOTYPE), (worker.ENTRY, tarfile.REGTYPE)):
            with self.subTest(name=name, kind=kind):
                with tarfile.open(self.bundle, "w:gz", pax_headers={"comment": worker.TARGET}) as tar:
                    member = tarfile.TarInfo(name)
                    member.type = kind
                    member.size = len(SECRET)
                    tar.addfile(member, io.BytesIO(SECRET.encode()))
                self.invoke(True, error=True)
        self.bundle.write_bytes(self.old)
        self.invoke(True, error="E_COMMIT")
        self.assertEqual(self.probes + self.actions, [])

    def test_reject_duplicate_and_forged_contents(self):
        for duplicate in (True, False):
            with tarfile.open(fileobj=io.BytesIO(self.target)) as src, tarfile.open(
                    self.bundle, "w:gz", pax_headers={"comment": worker.TARGET}) as dest:
                for item in src:
                    if item.name == worker.ENTRY:
                        if duplicate:
                            dest.addfile(item, src.extractfile(item))
                        dest.addfile(item, io.BytesIO(b"x" * item.size))
                    else:
                        dest.addfile(item, src.extractfile(item) if item.isfile() else None)
            self.invoke(True, error="E_MEMBER" if duplicate else "E_PAYLOAD")
        self.assertEqual(self.probes + self.actions, [])

    def test_publish_must_be_explicit_false(self):
        for publish in (None, {}, {"enabled": True}, {"enabled": 0}, {"enabled": "false"}):
            write(self.config, dict(self.cfg, publish=publish))
            self.invoke(True, error=True)
        del self.cfg["publish"]
        write(self.config, self.cfg)
        self.invoke(True, error="E_PUBLISH")
        self.assertEqual(self.actions + self.probes, [])

    def test_real_node_refuses_bad_config(self):
        self.cfg["model"]["endpoint"] = SECRET
        write(self.config, self.cfg)
        self.invoke(True, error="E_CHECK")
        self.assertIn("--check-config", self.probes[-1])
        self.assertEqual(self.actions, [])

    def test_missing_credentials_or_wrong_entry(self):
        (self.process / "environ").write_bytes(b"")
        self.invoke(True, error="E_CREDENTIAL")
        (self.process / "cmdline").write_text("node\0other.mjs\0--config\0" + str(self.config))
        self.invoke(True, error="E_PROCESS")
        self.assertEqual(self.actions + self.probes, [])

    def test_journal_fail_closed(self):
        for state in ("claimed", "executing", "cleanup-pending", "candidate-blocked", "proposal-pending",
                      "outbox", "proposed", "unknown", None):
            write(self.journal, dict(version=1, records={**self.records, self.task_id: dict(self.done, state=state)}))
            self.invoke(True, error="E_BUSY")
        for extra in (dict(resources={}), dict(outbox={}), dict(recoveryState="claimed"),
                      dict(known={"uncertain": True}), dict(resourceVersion=True), dict(claim={})):
            write(self.journal, dict(version=1, records={**self.records, self.task_id: {**self.done, **extra}}))
            self.invoke(True, error=True)
        for data in (b"{", b'{"version":1,"version":1,"records":{}}', b'{"version":1,"records":[]}',
                     b'{"version":1,"records":{}}', b'{"version":2,"records":{}}'):
            self.journal.write_bytes(data)
            self.invoke(True, error=True)
        self.journal.unlink()
        self.invoke(True, error=True)
        self.assertEqual(self.actions + self.probes, [])

    def test_symlink_external_paths_and_drift(self):
        actual = self.root.with_name("real")
        self.root.rename(actual)
        self.root.symlink_to(actual)
        self.invoke(True, error="E_DIRECTORY")
        self.root.unlink()
        actual.rename(self.root)
        self.cfg["dataDir"] = str(self.root / "apps")
        write(self.config, self.cfg)
        self.invoke(True, error="E_EXTERNAL")
        entry = self.root / worker.ENTRY
        entry.write_text(SECRET)
        self.invoke(True, error="E_SOURCE")
        entry.unlink()
        entry.symlink_to(self.config)
        self.invoke(True, error=True)
        self.assertEqual(self.probes + self.actions, [])

    def test_lock_and_late_activity(self):
        saved = self.lock.read_bytes()
        write(self.lock, {"pid": 9, "host": "other"})
        self.invoke(True, error="E_LOCK")
        self.lock.write_bytes(saved)
        real = worker.check_config

        def late(runtime, stage):
            real(runtime, stage)
            self.done["state"] = "claimed"
            write(self.journal, dict(version=1, records=self.records))

        self.replace(worker, "check_config", late)
        self.invoke(True, error="E_BUSY")
        self.assertEqual(self.actions, [])

    def test_after_stop_race_never_swaps_or_replays(self):
        original = worker.inventory(self.root)

        def late(argv, **kwargs):
            result = self.command(argv, **kwargs)
            if argv[1] == "stop":
                self.done["state"] = "outbox"
                write(self.journal, dict(version=1, records=self.records))
            return result

        self.replace(worker.subprocess, "run", late)
        self.invoke(True, error="E_RECOVERY_REQUIRED")
        self.assertEqual(self.actions, ["stop"])
        self.assertEqual(worker.inventory(self.root), original)

    def test_failed_exchange_restarts_original(self):
        old = worker.inventory(self.root)

        def fail(*args):
            raise OSError(SECRET)

        self.replace(worker, "exchange", fail)
        self.invoke(True, error="E_ROLLED_BACK")
        self.assertEqual(worker.inventory(self.root), old)
        self.assertEqual(self.actions, ["stop", "start"])

    def test_failed_new_start_rolls_back_and_verifies(self):
        old = worker.inventory(self.root)
        before = self.protected()[:2]

        def broken(argv, **kwargs):
            result = self.command(argv, **kwargs)
            if self.actions == ["stop", "start"] and argv[1] == "start":
                raise subprocess.TimeoutExpired(SECRET, 20)
            return result

        self.replace(worker.subprocess, "run", broken)
        self.invoke(True, error="E_ROLLED_BACK")
        self.assertEqual(self.actions, ["stop", "start", "stop", "start"])
        self.assertEqual(worker.inventory(self.root), old)
        self.assertEqual(self.protected()[:2], before)
        self.assertEqual(worker.running().pid, self.pid)

    def test_reverse_exchange_failure_retains_old_directory(self):
        old = worker.inventory(self.root)
        real = worker.exchange

        exchanged = False

        def once(left, right):
            nonlocal exchanged
            if not exchanged:
                real(left, right)
                exchanged = True
                raise InterruptedError(SECRET)
            raise OSError(SECRET)

        self.replace(worker, "exchange", once)
        self.invoke(True, error="E_RECOVERY_REQUIRED")
        backup, = self.root.parent.glob(".worker-backup-*/source")
        self.assertEqual(worker.inventory(backup), old)
        self.assertEqual(self.pid, 0)


if __name__ == "__main__":
    unittest.main()
