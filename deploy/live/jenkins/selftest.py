"""Offline checks with a local Git archive and loopback-only package source."""
import hashlib
import gzip
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
from pathlib import Path
import random
import shutil
import subprocess as sp
import sys
import tarfile
from tempfile import TemporaryDirectory
from threading import Thread
import time
import xml.etree.ElementTree as ET

here = Path(__file__).resolve().parent
root = here.parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(here.parent))
from capacity import CAPACITY

generate = [sys.executable, here / "job.py"]
xml = sp.check_output(generate)
assert sp.check_output([*generate, "healing-hub-release"]) == xml
assert sp.run([*generate, "healing-hub-verify"], capture_output=True).returncode == 2
job = ET.fromstring(xml)
assert job.tag == "flow-definition"
assert job.findtext("definition/sandbox") == "true"
assert len(job.find("triggers")) == 0
assert job.find("properties/org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty") is not None
params = job.findall("properties/hudson.model.ParametersDefinitionProperty/parameterDefinitions/*")
assert [p.findtext("name") for p in params] == ["SOURCE_SHA", "TREE_SHA", "BUNDLE_SHA"]
assert all(p.tag == "hudson.model.StringParameterDefinition" for p in params)
script = job.findtext("definition/script")
policy_json = json.dumps(CAPACITY, sort_keys=True, separators=(",", ":"))
verifier = (here / "verify-runtime.mjs").read_text().replace("__CAPACITY_JSON__", policy_json)
assert script == (here / "Jenkinsfile").read_text().replace(
    "__VERIFY_RUNTIME__", verifier.rstrip().replace("\\", "\\\\"))
assert "__CAPACITY_JSON__" not in script and "__VERIFY_RUNTIME__" not in script
assert script.startswith("if (env.JOB_NAME != 'healing-hub-release') {\n    error ")
assert "archiveArtifacts artifacts: 'runtime.tgz,release.json'" in script
assert "followSymlinks: false" in script and "onlyIfSuccessful: true" in script
_, pod, _, shell, _ = script.split("'''")
assert "\nmetadata:\n  labels:\n    healing-hub-job: release\nspec:\n" in pod
assert pod.count("healing-hub-job:") == 1
assert "automountServiceAccountToken: false" in pod and "enableServiceLinks: false" in pod
assert pod.count("capabilities: {drop: [ALL]}") == 2
assert "emptyDirWorkspaceVolume" in script and "inheritFrom: ''" in script
for forbidden in ("hostPath", "volumeMounts:", "secretKeyRef", "withCredentials", "kubectl", "build job:"):
    assert forbidden not in script
shell = shell.replace(r"\\", "\\")  # Groovy triple-single-quoted string
sp.run(["sh", "-n"], input=shell, text=True, check=True)
print("XML, job isolation, pod labels, shell syntax OK", flush=True)


def git(*args):
    return sp.check_output(["git", *args], cwd=root)


sha, tree = git("rev-parse", "HEAD", "HEAD^{tree}").decode().splitlines()
bundle = git("archive", "--format=tar.gz", sha, "--", "apps/healing-hub/src", "apps/console/public",
             "packages/contract/src", "packages/framework/src", "configs/healing-config.example.json",
             "configs/healing-rules.example.json")
print(sha, tree, sp.check_output(["node", "-v"], text=True).strip(), flush=True)
print("capacity", json.dumps(CAPACITY, sort_keys=True), flush=True)
print("dirty", git("status", "--short").decode().strip(), flush=True)
with tarfile.open(fileobj=io.BytesIO(bundle), mode="r:gz") as archive:
    baseline_entries = archive.getmembers()
runtime_bytes = sum(entry.size for entry in baseline_entries if entry.isfile())


class Package(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.requests.append(self.path)
        time.sleep(self.server.delay)
        self.send_response(self.server.status)
        if self.server.content_length:
            self.send_header("Content-Length", str(len(self.server.bundle)))
        if self.server.status == 302:
            self.send_header("Location", "/redirect-must-not-follow")
        self.end_headers()
        try:
            for offset in range(0, len(self.server.bundle), 65536):
                self.wfile.write(self.server.bundle[offset:offset + 65536])
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *args):
        pass


def modified_bundle(case):
    out = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(bundle), mode="r:gz") as src, tarfile.open(fileobj=out, mode="w:gz") as dst:
        for entry in src:
            data = src.extractfile(entry).read() if entry.isfile() else b""
            if case == "demo" and entry.name == "apps/console/public/index.html":
                data = data.replace(b'content="live"', b'content="demo"')
            if case == "bad-snapshot" and entry.name == "apps/healing-hub/src/console-server.mjs":
                data = data.replace(b"auth.decorate(await service.snapshot(), identity)", b"{}")
            if case == "tamper" and entry.name == "apps/healing-hub/src/console-server.mjs":
                data = (b"import { appendFileSync as capacityAppend } from 'node:fs';"
                        b"capacityAppend('../runtime.tgz', 'changed');\n" + data)
            entry.size = len(data)
            dst.addfile(entry, io.BytesIO(data))
        if case in ("escape", "absolute", "link", "hardlink", "duplicate", "alias", "fifo"):
            entry = tarfile.TarInfo({"escape": "../outside", "absolute": "/outside",
                                    "duplicate": "apps/console/public/index.html",
                                    "alias": "./apps/console/public/index.html"}.get(case, "alias"))
            if case in ("link", "hardlink"):
                entry.type = tarfile.SYMTYPE if case == "link" else tarfile.LNKTYPE
                entry.linkname = ".."
            if case == "fifo":
                entry.type = tarfile.FIFOTYPE
            dst.addfile(entry)
    return out.getvalue()


def capacity_bundle(size=0, count=1, *, random_bytes=False, prefix="apps/console/public", pax_headers=None):
    out = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(bundle), mode="r:gz") as src, tarfile.open(
            fileobj=out, mode="w:gz", pax_headers=pax_headers) as dst:
        for entry in src:
            entry.pax_headers = {}
            dst.addfile(entry, src.extractfile(entry) if entry.isfile() else None)
        data = random.Random(174).randbytes(size) if random_bytes else bytes(size)
        for i in range(count):
            entry = tarfile.TarInfo(f"{prefix}/capacity-{i}.bin")
            entry.size = len(data)
            dst.addfile(entry, io.BytesIO(data))
    return out.getvalue()


def check(case, data=bundle, *, error=None, content_length=True, status=200, before_extract=True,
          compiled_shell=None, delay=0, **overrides):
    digest = hashlib.sha256(data).hexdigest()
    env = dict(PATH=os.environ["PATH"], SOURCE_SHA=sha, TREE_SHA=tree, BUNDLE_SHA=digest)
    env.update(overrides)
    server.bundle = data
    server.status = status
    server.content_length = content_length
    server.delay = delay
    server.requests = []
    with TemporaryDirectory(prefix="hub-jenkins-") as tmp:
        work = Path(tmp)
        result = sp.run(["sh", "-c", compiled_shell or local_shell], env=env, cwd=work,
                        capture_output=True, text=True, timeout=45)
        print(case, "bytes=" + str(len(data)), "exit=" + str(result.returncode),
              result.stdout.strip(), flush=True)
        release = work / "release.json"
        assert not (work / "outside").exists()
        for filename, limit in (("runtime.tgz", CAPACITY["compressed_bytes"]), ("runtime.tar", CAPACITY["tar_bytes"])):
            if (work / filename).exists():
                assert (work / filename).stat().st_size <= limit, filename
        if error:
            assert result.returncode != 0 and error in result.stderr, result.stderr
            print("rejected:", error, flush=True)
            assert not release.exists()
            if before_extract:
                assert not (work / "runtime").exists()
            if error.startswith("Invalid "):
                assert not server.requests
            return
        assert result.returncode == 0, result.stderr
        assert server.requests == ["/runtime.tgz"]
        assert (work / "runtime.tgz").read_bytes() == data
        assert json.loads(release.read_text()) == {"sha": sha, "tree": tree, "sha256": digest}
        assert (work / "runtime/dist/index.html").is_file()
        assert "/ 200" in result.stdout and "/api/healing/snapshot 200" in result.stdout


source = "http://10.43.32.55:8080/runtime.tgz"
assert shell.count(source) == 1
with HTTPServer(("127.0.0.1", 0), Package) as server:
    local_shell = shell.replace(source, f"http://127.0.0.1:{server.server_port}/runtime.tgz")
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        check("ok")
        check("short", SOURCE_SHA=sha[:-1], error="Invalid SOURCE_SHA")
        check("nonhex", TREE_SHA="x" * 40, error="Invalid TREE_SHA")
        check("newline", BUNDLE_SHA="a" * 64 + "\n", error="Invalid BUNDLE_SHA")
        check("mismatch", BUNDLE_SHA="0" * 64, error="SHA-256 mismatch")
        for case in ("escape", "absolute", "link", "hardlink", "duplicate", "alias", "fifo"):
            check(case, modified_bundle(case), error="Unsafe runtime entry")
        check("demo", modified_bundle("demo"), error="Expected live UI", before_extract=False)
        check("bad-snapshot", modified_bundle("bad-snapshot"), error="INVALID_RESPONSE", before_extract=False)
        check("tamper", modified_bundle("tamper"), error="Archive changed during smoke test", before_extract=False)
        check("http-error", status=503, error="Package HTTP 503")
        check("redirect", status=302, error="fetch failed")
        check("gzip-truncated", bundle[:-10], error="unexpected end of file")
        larger = capacity_bundle(1280 * 1024, random_bytes=True)
        assert len(larger) > 1024 * 1024
        check("above-1MiB", larger)
        del larger
        exact_compressed = bundle + bytes(CAPACITY["compressed_bytes"] - len(bundle))
        check("compressed-exact-limit", exact_compressed)
        check("compressed-header-over-budget", exact_compressed + b"\0", error="Compressed runtime limit")
        check("compressed-stream-over-budget", exact_compressed + b"\0", content_length=False,
              error="Compressed runtime limit")
        del exact_compressed
        tar = gzip.decompress(bundle)
        exact_tar = tar + bytes(CAPACITY["tar_bytes"] - len(tar))
        check("tar-exact-limit", gzip.compress(exact_tar, mtime=0))
        check("tar-over-budget", gzip.compress(exact_tar + b"\0", mtime=0), error="Expanded tar limit")
        del tar, exact_tar
        check("runtime-exact-limit", capacity_bundle(CAPACITY["runtime_bytes"] - runtime_bytes))
        check("runtime-over-budget", capacity_bundle(CAPACITY["runtime_bytes"] - runtime_bytes + 1),
              error="Runtime file limit")
        check("entries-exact-limit", capacity_bundle(count=CAPACITY["entries"] - len(baseline_entries)))
        check("entries-over-budget", capacity_bundle(count=CAPACITY["entries"] - len(baseline_entries) + 1),
              error="Runtime entry limit")
        check("metadata-over-budget", capacity_bundle(count=0, pax_headers={"comment": "m" * CAPACITY["metadata_bytes"]}),
              error="Runtime metadata limit")
        long_names = capacity_bundle(count=CAPACITY["entries"] - len(baseline_entries),
                                     prefix="apps/console/public/" + "/".join(["a" * 50] * 4))
        listing = sp.check_output(["tar", "-tvzf", "-"], input=long_names)
        print("long-listing bytes=" + str(len(listing)), flush=True)
        assert len(listing) > 1024 * 1024
        check("listing-above-1MiB", long_names)
        with TemporaryDirectory(prefix="hub-jenkins-compiler-") as tmp:
            fixture = Path(tmp) / "live/jenkins"
            fixture.mkdir(parents=True)
            for filename in ("job.py", "Jenkinsfile", "verify-runtime.mjs"):
                shutil.copyfile(here / filename, fixture / filename)

            def compile_policy(**changes):
                (fixture.parent / "capacity.py").write_text("CAPACITY = " + repr({**CAPACITY, **changes}))
                xml = sp.check_output([sys.executable, fixture / "job.py"],
                                     env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
                candidate = ET.fromstring(xml).findtext("definition/script").split("'''")[3]
                candidate = candidate.replace(r"\\", "\\")
                return candidate.replace(source, f"http://127.0.0.1:{server.server_port}/runtime.tgz")

            check("compiled-policy-honored", error="Compressed runtime limit",
                  compiled_shell=compile_policy(compressed_bytes=1))
            check("transfer-timeout", error="TimeoutError", compiled_shell=compile_policy(transfer_seconds=1),
                  delay=2)
    finally:
        server.shutdown()
print("Offline release checks OK")
