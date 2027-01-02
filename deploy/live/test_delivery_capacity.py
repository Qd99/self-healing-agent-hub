"""Loopback OCI and Jenkins delivery boundaries, with no real credential reads."""
import gzip
import hashlib
import io
import json
from pathlib import Path
import socket
import tarfile
import tempfile
import threading
from types import SimpleNamespace
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import Mock, patch
from urllib.request import Request, build_opener

import activate
from capacity import CAPACITY
import release
import runtime_image
import test_capacity as fixtures
from test_runtime_image import BLOBS, MANIFESTS, Handler


TOKEN_PATH = Path("/root/defect-pipeline/jenkins-api-token")
JENKINS_URL = "http://10.43.213.26:8080/job/healing-hub-release/"


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Loopback:
    def start_http(self, handler):
        server = HTTPServer(("127.0.0.1", 0), handler)
        self.addCleanup(server.server_close)
        connect = socket.create_connection

        def loopback_only(address, *args, **kwargs):
            self.assertEqual(address, server.server_address, "HTTP must stay on the disposable loopback server")
            return connect(address, *args, **kwargs)

        guard = patch.object(socket, "create_connection", loopback_only)
        guard.start()
        self.addCleanup(guard.stop)
        thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.shutdown)
        return server


class OCICapacity(Loopback, fixtures.PackageFixture):
    def setUp(self):
        super().setUp()
        self.registry = self.start_http(Handler)
        address = f"127.0.0.1:{self.registry.server_port}"
        self.registry.origin = "http://" + address
        self.registry.state = "?_state=capacity-fixture%3D"
        self.registry.calls = []
        self.registry.objects = {}
        self.registry.overrides = {}
        self.registry.session = None
        registry = patch.object(runtime_image, "_REGISTRY", address)
        registry.start()
        self.addCleanup(registry.stop)

    def image_bundle(self, digest):
        manifest = json.loads(self.registry.objects[MANIFESTS + digest])
        self.assertEqual(len(manifest["layers"]), 1)
        descriptor = manifest["layers"][0]
        layer = self.registry.objects[BLOBS + descriptor["digest"]]
        self.assertEqual(descriptor["size"], len(layer))
        self.assertEqual(descriptor["digest"], "sha256:" + sha(layer))
        with tarfile.open(fileobj=io.BytesIO(layer), mode="r:") as archive:
            self.assertEqual(archive.getnames(), ["runtime.tgz"])
            member = archive.getmember("runtime.tgz")
            self.assertEqual(member.mode, 0o444)
            return archive.extractfile(member).read()

    def test_real_package_over_1mib_and_tar_over_8mib_round_trips_oci_to_activation(self):
        files = fixtures.growth_files()
        body = self.package(self.prepare(files))
        self.assertGreater(len(body), fixtures.MIB)
        self.assertGreater(len(gzip.decompress(body)), 8 * fixtures.MIB)
        predicted = runtime_image.manifest_digest(body, sha(body))
        self.assertEqual(runtime_image.publish(body, sha(body)), predicted)
        delivered = self.image_bundle(predicted)
        self.assertEqual(delivered, body)
        bundle = self.root / "verified.tgz"
        bundle.write_bytes(delivered)
        target = self.root / "runtime"
        receipt = dict(sha=fixtures.COMMIT, tree=fixtures.TREE, sha256=sha(body))
        hashes = activate.unpack(bundle, receipt, target)
        self.assertEqual(hashes, {name: hashlib.sha256(data).digest() for name, data in files.items()})
        for name, data in files.items():
            self.assertEqual((target / name).read_bytes(), data)
            expected_mode = 0o755 if name.endswith("/index.mjs") else 0o644
            self.assertEqual((target / name).stat().st_mode & 0o777, expected_mode)
        self.registry.calls.clear()
        self.assertEqual(runtime_image.publish(body, sha(body)), predicted)
        self.assertTrue(self.registry.calls)
        self.assertTrue(all(method == "GET" for method, _ in self.registry.calls))

    def test_oci_and_activation_share_the_exact_compressed_limit(self):
        files = fixtures.runtime_files()
        body = self.package(self.prepare(files))
        bundle = self.root / "verified.tgz"
        bundle.write_bytes(body)
        receipt = dict(sha=fixtures.COMMIT, sha256=sha(body))
        self.assertIs(runtime_image.CAPACITY, CAPACITY)
        self.assertIs(activate.CAPACITY, CAPACITY)
        with patch.dict(CAPACITY, compressed_bytes=len(body)):
            expected = runtime_image.manifest_digest(body, sha(body))
            self.assertEqual(runtime_image.publish(body, sha(body)), expected)
            self.assertEqual(self.image_bundle(expected), body)
            self.assertEqual(len(activate.unpack(bundle, receipt, self.root / "exact")), len(files))
        self.registry.calls.clear()
        with patch.dict(CAPACITY, compressed_bytes=len(body) - 1):
            for operation in (runtime_image.manifest_digest, runtime_image.publish):
                with self.subTest(operation=operation.__name__), self.assertRaisesRegex(RuntimeError, "runtime size"):
                    operation(body, sha(body))
            with self.assertRaisesRegex(activate.Refused, "file-too-large"):
                activate.unpack(bundle, receipt, self.root / "over")
        self.assertEqual(self.registry.calls, [])
        self.assertFalse((self.root / "over").exists())

    def test_oci_oversize_and_digest_mismatch_preserve_the_existing_image(self):
        original = self.package(self.prepare(fixtures.runtime_files()))
        digest = runtime_image.publish(original, sha(original))
        objects = self.registry.objects.copy()
        self.registry.calls.clear()
        with patch.dict(CAPACITY, compressed_bytes=len(original)):
            for body, expected in ((original + b"!", sha(original + b"!")), (original, "0" * 64)):
                with self.subTest(size=len(body)), self.assertRaises(RuntimeError):
                    runtime_image.publish(body, expected)
        self.assertEqual(self.registry.calls, [])
        self.assertEqual(self.registry.objects, objects)
        self.assertEqual(self.image_bundle(digest), original)

    def test_oci_transport_timeout_comes_from_the_same_policy(self):
        connect = runtime_image.HTTPConnection
        body = b"bounded transport fixture"
        with patch.dict(CAPACITY, transfer_seconds=7), \
                patch.object(runtime_image, "HTTPConnection", wraps=connect) as connection:
            runtime_image.publish(body, sha(body))
        self.assertTrue(connection.call_args_list)
        for call in connection.call_args_list:
            self.assertEqual(call.kwargs["timeout"], 7)

    def test_accepted_file_over_legacy_read_limit_remains_reconcilable(self):
        files = fixtures.runtime_files()
        name = "apps/console/public/padding.txt"
        files[name] = b"x" * (32 * fixtures.MIB + 1)
        body = self.package(self.prepare(files))
        receipt = dict(sha=fixtures.COMMIT, tree=fixtures.TREE, sha256=sha(body))
        bundle = self.root / "snapshots" / fixtures.COMMIT / "verified.tgz"
        bundle.parent.mkdir(parents=True)
        bundle.write_bytes(body)
        live = self.root / "live"
        activate.unpack(bundle, receipt, live)
        (live / activate.MANIFEST).write_text(json.dumps(receipt))
        (self.root / "channel.json").write_text(json.dumps(receipt))
        with patch.object(release, "ROOT", self.root), patch.object(activate, "ROOT", live), \
                patch.object(release, "head", return_value=fixtures.COMMIT), \
                patch.object(release.channel, "synced", return_value=True):
            release.reconcile(False)
            with (live / name).open("ab") as output:
                output.write(b"!")
            with self.assertRaisesRegex(RuntimeError, "live file drift"):
                release.reconcile(False)
        with self.assertRaisesRegex(activate.Refused, "file-too-large"):
            activate.read(live / name)


class JenkinsHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.paths.append(self.path)
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.server.body)))
        self.end_headers()
        try:
            self.wfile.write(self.server.body)
        except (BrokenPipeError, ConnectionResetError):
            pass


class JenkinsCapacity(Loopback, unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.bundle = self.root / "verified.tgz"
        self.previous = b"previous verified artifact must survive rejection"
        self.bundle.write_bytes(self.previous)
        self.server = self.start_http(JenkinsHandler)
        self.server.body = b""
        self.server.paths = []
        self.reads = []
        self.timeouts = []

        def synthetic_token(path, *args, **kwargs):
            self.assertEqual(path, TOKEN_PATH, "only the existing Jenkins token path may be intercepted")
            return "synthetic-token-for-loopback-only\n"

        def loopback_request(url, **kwargs):
            self.assertTrue(url.startswith(JENKINS_URL))
            target = f"http://127.0.0.1:{self.server.server_port}/" + url.removeprefix(JENKINS_URL)
            return Request(target, **kwargs)

        def recording_opener(*handlers):
            opener = build_opener(*handlers)
            real_open = opener.open

            def open_response(request, *, timeout):
                self.timeouts.append(timeout)
                response = real_open(request, timeout=timeout)
                response.read = Mock(wraps=response.read)
                self.reads.append(response.read)
                return response

            opener.open = open_response
            return opener

        for item in (patch.object(Path, "read_text", autospec=True, side_effect=synthetic_token),
                     patch.object(release, "Request", side_effect=loopback_request),
                     patch.object(release, "build_opener", side_effect=recording_opener)):
            item.start()
            self.addCleanup(item.stop)

    def assert_no_pending_files(self):
        self.assertEqual(sorted(path.name for path in self.root.iterdir()), ["verified.tgz"])

    def assert_previous_preserved(self):
        self.assertEqual(self.bundle.read_bytes(), self.previous)
        self.assert_no_pending_files()

    def test_metadata_accepts_configured_limit_without_a_binary_temporary_file(self):
        self.assertIs(release.CAPACITY, CAPACITY)
        limit = CAPACITY["metadata_bytes"]
        self.server.body = b"m" * limit
        with patch.object(release.tempfile, "NamedTemporaryFile", side_effect=AssertionError("metadata is not a bundle")):
            self.assertEqual(release.jenkins("api/json"), self.server.body)
        self.reads[-1].assert_called_once_with(limit + 1)
        self.assertEqual(self.timeouts, [CAPACITY["transfer_seconds"]])
        self.assert_previous_preserved()

    def test_metadata_rejects_limit_plus_one_while_binary_accepts_the_same_bytes(self):
        self.server.body = b"m" * (CAPACITY["metadata_bytes"] + 1)
        with self.assertRaisesRegex(RuntimeError, "invalid Jenkins response"):
            release.jenkins("api/json")
        self.assert_previous_preserved()
        release.jenkins("42/artifact/runtime.tgz", bundle=self.bundle, expected_hash=sha(self.server.body))
        self.assertEqual(self.bundle.read_bytes(), self.server.body)
        self.assert_no_pending_files()
        self.assertGreater(self.reads[-1].call_count, 1)

    def test_binary_accepts_configured_limit_in_bounded_chunks_and_cleans_temporary_file(self):
        limit = CAPACITY["compressed_bytes"]
        self.server.body = b"b" * limit
        release.jenkins("42/artifact/runtime.tgz", bundle=self.bundle, expected_hash=sha(self.server.body))
        self.assertEqual(self.bundle.read_bytes(), self.server.body)
        self.assert_no_pending_files()
        sizes = [call.args[0] for call in self.reads[-1].call_args_list]
        self.assertGreater(len(sizes), (limit + 65535) // 65536)
        self.assertTrue(all(0 < size <= 65536 for size in sizes))
        self.assertEqual(sizes[-1], 1)
        self.assertEqual(self.timeouts, [CAPACITY["transfer_seconds"]])

    def test_binary_rejects_limit_plus_one_preserving_verified_and_cleaning_temporary_file(self):
        self.server.body = b"b" * (CAPACITY["compressed_bytes"] + 1)
        with self.assertRaisesRegex(RuntimeError, "Jenkins artifact too large"):
            release.jenkins("42/artifact/runtime.tgz", bundle=self.bundle, expected_hash=sha(self.server.body))
        self.assert_previous_preserved()
        sizes = [call.args[0] for call in self.reads[-1].call_args_list]
        self.assertTrue(all(0 < size <= 65536 for size in sizes))
        self.assertEqual(sizes[-1], 1)

    def test_digest_mismatch_and_empty_download_never_replace_verified(self):
        for body, expected in ((b"different payload" * 8192, "0" * 64), (b"", sha(b""))):
            with self.subTest(size=len(body)):
                self.server.body = body
                with self.assertRaisesRegex(RuntimeError, "artifact mismatch"):
                    release.jenkins("42/artifact/runtime.tgz", bundle=self.bundle, expected_hash=expected)
                self.assert_previous_preserved()

    def test_small_patched_binary_limit_also_accepts_exactly_and_rejects_one_byte_over(self):
        body = b"small deterministic artifact"
        with patch.dict(CAPACITY, compressed_bytes=len(body)):
            self.server.body = body
            release.jenkins("42/artifact/runtime.tgz", bundle=self.bundle, expected_hash=sha(body))
            self.previous = body
            self.assert_previous_preserved()
            self.server.body = body + b"!"
            with self.assertRaisesRegex(RuntimeError, "Jenkins artifact too large"):
                release.jenkins("42/artifact/runtime.tgz", bundle=self.bundle, expected_hash=sha(self.server.body))
            self.assert_previous_preserved()

    def test_interrupted_stream_cleans_partially_written_temporary_file(self):
        owner = self

        class Interrupted(io.BytesIO):
            status = 200

            def read(self, size):
                if self.tell():
                    owner.assertEqual(owner.bundle.read_bytes(), owner.previous)
                    owner.assertEqual(len(list(owner.root.glob("verified-*"))), 1)
                    raise TimeoutError("synthetic interrupted loopback transfer")
                return super().read(size)

        response = Interrupted(b"chunk" * 20000)
        opener = SimpleNamespace(open=lambda *args, **kwargs: response)
        with patch.object(release, "build_opener", return_value=opener):
            with self.assertRaisesRegex(TimeoutError, "synthetic interrupted"):
                release.jenkins("42/artifact/runtime.tgz", bundle=self.bundle, expected_hash="0" * 64)
        self.assert_previous_preserved()
        self.assertTrue(response.closed)

    def test_atomic_replace_failure_preserves_verified_and_removes_pending(self):
        self.server.body = b"valid download before synthetic rename failure"
        owner = self

        def refuse_replace(pending, target):
            owner.assertEqual(pending.parent, owner.root)
            owner.assertTrue(pending.name.startswith("verified-"))
            owner.assertEqual(target, owner.bundle)
            owner.assertEqual(pending.read_bytes(), owner.server.body)
            raise OSError("synthetic rename failure")

        with patch.object(Path, "replace", autospec=True, side_effect=refuse_replace):
            with self.assertRaisesRegex(OSError, "synthetic rename failure"):
                release.jenkins("42/artifact/runtime.tgz", bundle=self.bundle, expected_hash=sha(self.server.body))
        self.assert_previous_preserved()

    def test_metadata_and_binary_share_policy_transfer_timeout(self):
        self.server.body = b"timeout policy fixture"
        with patch.dict(CAPACITY, transfer_seconds=7):
            self.assertEqual(release.jenkins("api/json"), self.server.body)
            release.jenkins("42/artifact/runtime.tgz", bundle=self.bundle, expected_hash=sha(self.server.body))
        self.assertEqual(self.timeouts, [7, 7])
        self.assert_no_pending_files()


if __name__ == "__main__":
    unittest.main()
