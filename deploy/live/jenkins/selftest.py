"""Offline checks with a local Git archive and loopback-only package source."""
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tarfile
from tempfile import TemporaryDirectory
from threading import Thread
import xml.etree.ElementTree as ET

here = Path(__file__).resolve().parent
root = here.parents[2]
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
assert script == (here / "Jenkinsfile").read_text()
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


class Package(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.requests.append(self.path)
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.server.bundle)))
        self.end_headers()
        self.wfile.write(self.server.bundle)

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
            entry.size = len(data)
            dst.addfile(entry, io.BytesIO(data))
        if case in ("escape", "link"):
            entry = tarfile.TarInfo("../outside" if case == "escape" else "alias")
            if case == "link":
                entry.type = tarfile.SYMTYPE
                entry.linkname = ".."
            dst.addfile(entry)
    return out.getvalue()


def check(case, data=bundle, *, error=None, **overrides):
    digest = hashlib.sha256(data).hexdigest()
    env = dict(PATH=os.environ["PATH"], SOURCE_SHA=sha, TREE_SHA=tree, BUNDLE_SHA=digest)
    env.update(overrides)
    server.bundle = data
    server.requests = []
    with TemporaryDirectory(dir=here) as tmp:
        work = Path(tmp)
        result = sp.run(["sh", "-c", local_shell], env=env, cwd=work, capture_output=True, text=True, timeout=45)
        print(case, result.returncode, result.stdout.strip(), flush=True)
        release = work / "release.json"
        assert not (work / "outside").exists()
        if error:
            assert result.returncode != 0 and error in result.stderr, result.stderr
            assert not release.exists()
            if overrides or case in ("escape", "link"):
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


source = "http://hub-packages.healing-hub-live.svc:8080/runtime.tgz"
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
        check("escape", modified_bundle("escape"), error="Unsafe runtime entry")
        check("link", modified_bundle("link"), error="Unsafe runtime entry")
        check("demo", modified_bundle("demo"), error="Expected live UI")
        check("bad-snapshot", modified_bundle("bad-snapshot"), error="INVALID_RESPONSE")
    finally:
        server.shutdown()
print("Offline release checks OK")
