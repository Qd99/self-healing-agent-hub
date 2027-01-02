"""Offline OCI publication against a disposable loopback registry."""
import hashlib
import http.client
import io
import json
import socket
import subprocess
import tarfile
import threading
import traceback
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch
from urllib.parse import parse_qs

import runtime_image
import source


REPO = "/v2/healing-hub/runtime"
BLOBS = REPO + "/blobs/"
UPLOADS = BLOBS + "uploads/"
MANIFESTS = REPO + "/manifests/"
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
BINARY = "application/octet-stream"
RAW = b"synthetic-private-bundle"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def digest(data):
    return "sha256:" + sha(data)


TAG = MANIFESTS + "sha256-" + sha(RAW)


def package_head():
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=source.ROOT.parents[1])

    commit, tree = git("log", "-1", "--format=%H %T").decode().split()
    paths = (*source.PATHS, *sorted(source.EXAMPLES))
    entries = []
    for row in git("ls-tree", "-rl", commit, "--", *paths).decode().splitlines():
        mode, kind, oid, size, name = row.split(maxsplit=4)
        entries.append(dict(mode=mode, type=kind, sha=oid, size=int(size), path=name))
    archive = git("archive", "--format=tar.gz", f"--prefix=self-healing-agent-hub-{commit}/",
                  commit, "--", *paths)
    # Supply the codeload file in memory. Run the real tar reader and Git blob checks.
    with patch("builtins.open", return_value=io.BytesIO(archive)):
        return source.package("source.tgz", dict(tree=entries, sha=tree, truncated=False), commit, tree)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, body=b"", **headers):
        key = self.command, self.path.partition("?")[0], status
        if key in self.server.overrides:
            status, body, headers = self.server.overrides[key]
        self.send_response_only(status)
        self.send_header("Content-Length", str(len(body)))
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self):
        self.server.calls.append(("GET", self.path))
        manifest = self.path.startswith(MANIFESTS)
        if manifest and self.headers.get("Accept") != MANIFEST:
            return self.reply(406)
        if self.path not in self.server.objects:
            return self.reply(404)
        body = self.server.objects[self.path]
        self.reply(200, body, **{"Docker-Content-Digest": digest(body),
                                 "Content-Type": MANIFEST if manifest else BINARY})

    def do_POST(self):
        self.server.calls.append(("POST", self.path))
        if self.path != UPLOADS or self.headers.get("Content-Length") != "0":
            return self.reply(400)
        self.server.session = UPLOADS + str(len(self.server.calls))
        self.reply(202, Location=self.server.origin + self.server.session + self.server.state)

    def do_PUT(self):
        path, _, query = self.path.partition("?")
        self.server.calls.append(("PUT", path))
        body = self.rfile.read(int(self.headers["Content-Length"]))
        content_digest = digest(body)
        if path == self.server.session:
            expected = parse_qs(self.server.state.removeprefix("?"))
            expected["digest"] = [content_digest]
            if (self.headers["Content-Type"] != BINARY or parse_qs(query, strict_parsing=True) != expected
                    or not query.startswith(self.server.state.removeprefix("?"))):
                return self.reply(400)
            self.server.session = None
            target = BLOBS + content_digest
        elif path.startswith(MANIFESTS) and not query and self.headers["Content-Type"] == MANIFEST:
            manifest = json.loads(body)
            for item in [manifest["config"], *manifest["layers"]]:
                if BLOBS + item["digest"] not in self.server.objects:
                    return self.reply(400)
            self.server.objects[path] = body
            target = MANIFESTS + content_digest
        else:
            return self.reply(400)
        self.server.objects[target] = body
        self.reply(201, Location=target, **{"Docker-Content-Digest": content_digest})


class RuntimeImage(unittest.TestCase):
    def setUp(self):
        registry = self.registry = HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(registry.server_close)
        self.assertNotEqual(registry.server_port, 30500)
        self.assertEqual(runtime_image._REGISTRY, "127.0.0.1:30500")
        address = f"127.0.0.1:{registry.server_port}"
        registry.origin = "http://" + address
        registry.state = "?_state=aB_9-%3D"
        registry.calls = []
        registry.objects = {}
        registry.overrides = {}
        registry.session = None
        connect = socket.create_connection

        def loopback_only(destination, *args, **kwargs):
            self.assertEqual(destination, registry.server_address)
            return connect(destination, *args, **kwargs)

        self.enterContext(patch.object(socket, "create_connection", loopback_only))
        self.enterContext(patch.object(runtime_image, "_REGISTRY", address))
        thread = threading.Thread(target=registry.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(registry.shutdown)

    def test_real_package_is_one_read_only_file_and_repeat_is_read_only(self):
        raw = package_head()
        expected = sha(raw)
        with patch.object(socket, "create_connection", side_effect=AssertionError("network")):
            predicted = runtime_image.manifest_digest(raw, expected)
            self.assertEqual(predicted, runtime_image.manifest_digest(raw, expected))
        self.assertRegex(predicted, r"^sha256:[0-9a-f]{64}$")
        self.assertEqual(runtime_image.publish(raw, expected), predicted)
        objects = self.registry.objects
        tag = MANIFESTS + "sha256-" + expected
        self.assertEqual(digest(objects[tag]), predicted)
        self.assertEqual(digest(objects[MANIFESTS + predicted]), predicted)
        manifest = json.loads(objects[tag])
        self.assertEqual(manifest["schemaVersion"], 2)
        self.assertEqual(manifest["mediaType"], MANIFEST)
        self.assertEqual(len(manifest["layers"]), 1)

        def read_blob(descriptor, media_type):
            blob = objects[BLOBS + descriptor["digest"]]
            self.assertEqual(descriptor, dict(mediaType=media_type, size=len(blob), digest=digest(blob)))
            return blob

        config = json.loads(read_blob(manifest["config"], "application/vnd.oci.image.config.v1+json"))
        layer = read_blob(manifest["layers"][0], "application/vnd.oci.image.layer.v1.tar")
        self.assertEqual((config["os"], config["architecture"]), ("linux", "amd64"))
        self.assertEqual(config["rootfs"], {"type": "layers", "diff_ids": [digest(layer)]})
        with tarfile.open(fileobj=io.BytesIO(layer), mode="r:") as tar:
            self.assertEqual(tar.getnames(), ["runtime.tgz"])
            member = tar.getmember("runtime.tgz")
            self.assertTrue(member.isfile())
            self.assertEqual((member.mode, member.uid, member.gid, member.mtime), (0o444, 0, 0, 0))
            self.assertEqual(sha(tar.extractfile(member).read()), expected)

        calls = self.registry.calls
        self.assertEqual([m for m, _ in calls if m != "GET"], ["POST", "PUT", "POST", "PUT", "PUT"])
        self.assertEqual(len(objects), 4)
        for path in objects:
            self.assertIn(("GET", path), calls)
        calls.clear()
        self.assertEqual(runtime_image.publish(raw, expected), predicted)
        self.assertCountEqual(calls, [("GET", path) for path in objects])

    def test_reject_invalid_input_before_io(self):
        large = bytes(source.CAPACITY["compressed_bytes"] + 1)
        for raw, expected in [(b"", sha(b"")), (large, sha(large)), (RAW, "0" * 64),
                              (RAW, sha(RAW).upper()), (RAW, sha(RAW) + "\n"), (RAW, sha(RAW)[:-1]),
                              (RAW, None), (bytearray(RAW), sha(RAW))]:
            for fn in (runtime_image.manifest_digest, runtime_image.publish):
                with self.subTest(fn=fn.__name__, size=len(raw), expected=expected), self.assertRaises(RuntimeError):
                    fn(raw, expected)
        self.assertEqual(self.registry.calls, [])

    def test_limit_is_inclusive_and_relative_upload_without_state_is_valid(self):
        self.registry.origin = ""
        self.registry.state = ""
        raw = bytes(source.CAPACITY["compressed_bytes"])
        self.assertEqual(runtime_image.publish(raw, sha(raw)), runtime_image.manifest_digest(raw, sha(raw)))

    def test_only_a_session_in_this_repository_may_receive_a_blob(self):
        session = UPLOADS + "abc-123"
        origin = self.registry.origin
        for location in (
            None, "", UPLOADS, UPLOADS + "..", session + "/more", session + "/../../other",
            UPLOADS + "%2e%2e", UPLOADS + "id%2Fpath", "/v2/other/blobs/uploads/id",
            origin + ".invalid" + session, origin + "@127.0.0.1" + session,
            "http://127.0.0.1:1" + session, "//127.0.0.1" + session,
            origin.replace("http:", "https:") + session, session + "#fragment",
            session + "?digest=abc", session + "?_state=ok&digest=abc",
            session + "?_state=ok%26digest%3Dabc", session + "?_state=x&_state=y",
        ):
            with self.subTest(location=location):
                self.registry.calls.clear()
                headers = {} if location is None else {"Location": location}
                self.registry.overrides["POST", UPLOADS, 202] = 202, b"", headers
                with self.assertRaises(RuntimeError):
                    runtime_image.publish(RAW, sha(RAW))
                self.assertEqual(self.registry.calls[-1], ("POST", UPLOADS))
                self.assertFalse(self.registry.objects)

    def test_redirects_are_never_followed_and_errors_are_not_cache_misses(self):
        for key, status in [
            (("GET", TAG, 404), 302), (("GET", TAG, 404), 401), (("GET", TAG, 404), 500),
            (("POST", UPLOADS, 202), 307), (("PUT", TAG, 201), 308),
        ]:
            with self.subTest(key=key, status=status):
                self.registry.objects.clear()
                self.registry.calls.clear()
                headers = {"Location": UPLOADS + "redirect"} if 300 <= status < 400 else {}
                self.registry.overrides = {key: (status, b"", headers)}
                with self.assertRaises(RuntimeError):
                    runtime_image.publish(RAW, sha(RAW))
                self.assertEqual(self.registry.calls[-1], key[:2])
                self.assertEqual(self.registry.calls.count(key[:2]), 1)

    def test_created_blob_must_not_point_back_to_an_upload_session(self):
        runtime_image.publish(RAW, sha(RAW))
        upload = next(path for method, path in self.registry.calls if method == "PUT")
        self.registry.calls.clear()
        self.registry.objects.clear()
        self.registry.overrides["PUT", upload, 201] = 201, b"", {"Location": upload}
        with self.assertRaises(RuntimeError):
            runtime_image.publish(RAW, sha(RAW))
        self.assertEqual(self.registry.calls[-1], ("PUT", upload))

    def test_inconsistent_manifest_receipt_is_rejected(self):
        for headers in [
            {"Docker-Content-Digest": digest(b"other")},
            {"Location": MANIFESTS + digest(b"other")},
            {"Location": "http://127.0.0.1:1" + TAG},
        ]:
            with self.subTest(headers=headers):
                self.registry.objects.clear()
                self.registry.overrides["PUT", TAG, 201] = 201, b"", headers
                with self.assertRaises(RuntimeError):
                    runtime_image.publish(RAW, sha(RAW))
                self.assertEqual(self.registry.calls[-1], ("PUT", TAG))

    def test_new_bundle_preserves_the_previous_reference(self):
        original = runtime_image.publish(RAW, sha(RAW))
        changed = RAW[:-1] + b"!"
        updated = runtime_image.publish(changed, sha(changed))
        self.assertNotEqual(original, updated)
        self.assertEqual(digest(self.registry.objects[TAG]), original)
        self.assertEqual(digest(self.registry.objects[MANIFESTS + "sha256-" + sha(changed)]), updated)
        self.registry.calls.clear()
        self.assertEqual(runtime_image.publish(RAW, sha(RAW)), original)
        self.assertTrue(all(method == "GET" for method, _ in self.registry.calls))

    def test_each_successful_upload_requires_exact_readback_even_with_correct_headers(self):
        runtime_image.publish(RAW, sha(RAW))
        for path, body in self.registry.objects.copy().items():
            headers = {"Docker-Content-Digest": digest(body),
                       "Content-Type": MANIFEST if path.startswith(MANIFESTS) else BINARY}
            corrupt = bytes([body[0] ^ 1]) + body[1:]
            for status, response in [(200, corrupt), (200, body + b"!"), (404, b"")]:
                with self.subTest(path=path, status=status, length=len(response)):
                    self.registry.objects.clear()
                    self.registry.calls.clear()
                    self.registry.overrides = {("GET", path, 200): (status, response, headers)}
                    with self.assertRaises(RuntimeError):
                        runtime_image.publish(RAW, sha(RAW))
                    self.assertIn(path, self.registry.objects)
                    self.assertEqual(self.registry.calls[-1], ("GET", path))
                    if path.startswith(BLOBS):
                        self.assertNotIn(TAG, self.registry.objects)

    def test_refuse_conflicting_tag_or_invalid_metadata_without_overwriting(self):
        runtime_image.publish(RAW, sha(RAW))
        manifest = self.registry.objects[TAG]
        for content, headers in [
            (b"other", {"Content-Type": MANIFEST}),
            (manifest, {"Content-Type": "text/html"}),
            (manifest, {"Content-Type": MANIFEST, "Docker-Content-Digest": digest(b"other")}),
            (manifest, {"Content-Type": MANIFEST, "Location": TAG}),
        ]:
            with self.subTest(headers=headers):
                self.registry.calls.clear()
                self.registry.overrides["GET", TAG, 200] = 200, content, headers
                with self.assertRaises(RuntimeError):
                    runtime_image.publish(RAW, sha(RAW))
                self.assertEqual(self.registry.calls, [("GET", TAG)])

    def test_retry_after_interruption_reuses_the_verified_blob(self):
        expected = runtime_image.publish(RAW, sha(RAW))
        first, second = [path for path in self.registry.objects if path.startswith(BLOBS)]
        self.registry.objects.clear()
        self.registry.overrides["GET", second, 404] = 503, b"", {}
        with self.assertRaises(RuntimeError):
            runtime_image.publish(RAW, sha(RAW))
        self.assertEqual(list(self.registry.objects), [first])
        self.registry.overrides.clear()
        self.registry.calls.clear()
        self.assertEqual(runtime_image.publish(RAW, sha(RAW)), expected)
        self.assertEqual(self.registry.calls.count(("POST", UPLOADS)), 1)
        self.assertEqual(self.registry.calls.count(("GET", first)), 1)

    def test_bundle_and_registry_errors_never_reach_logs(self):
        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(output), self.assertNoLogs(), \
                patch.object(http.client.HTTPConnection, "debuglevel", 1):
            runtime_image.publish(RAW, sha(RAW))
            self.registry.overrides["GET", TAG, 200] = 500, RAW, {"Location": RAW.decode()}
            with self.assertRaises(RuntimeError) as error:
                runtime_image.publish(RAW, sha(RAW))
            self.assertNotIn(RAW.decode(), str(error.exception))
            with patch.object(socket, "create_connection", side_effect=TimeoutError(RAW)):
                try:
                    runtime_image.publish(RAW, sha(RAW))
                except RuntimeError:
                    self.assertFalse(RAW.decode() in traceback.format_exc())
                else:
                    self.fail("request timeout was ignored")
        self.assertFalse(output.getvalue())


if __name__ == "__main__":
    unittest.main()
