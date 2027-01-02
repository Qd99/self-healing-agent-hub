"""Independent policy validation and deterministic runtime packaging regressions."""
import gzip
import hashlib
import io
import json
from pathlib import Path
import random
import tarfile
import tempfile
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

import activate
import capacity
import source
from test_package_order import COMMIT, TREE, manifest, pack


KIB = 1024
MIB = 1024 * KIB


def runtime_files():
    return {
        "apps/console/public/index.html": b"<html>capacity fixture</html>",
        "apps/console/public/app.js": b"export const capacity = 1;\n",
        "apps/healing-hub/src/index.mjs": b"export const hub = true;\n",
        "packages/framework/src/index.mjs": b"export const framework = 1;\n",
        "packages/contract/src/index.mjs": b"export const contract = 1;\n",
        "configs/healing-config.example.json": b"{}\n",
        "configs/healing-rules.example.json": b"[]\n",
    }


def growth_files(entropy_bytes=1152 * KIB):
    files = runtime_files()
    files["apps/console/public/entropy.bin"] = random.Random(174).randbytes(entropy_bytes)
    files["apps/console/public/padding.txt"] = b"x" * (9 * MIB)
    return files


class PackageFixture(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.input = self.root / "source.tgz"

    def prepare(self, files):
        self.input.write_bytes(pack(files, f"self-healing-agent-hub-{COMMIT}/"))
        return manifest(files)

    def package(self, rows):
        with redirect_stderr(io.StringIO()):
            return source.package(self.input, rows, COMMIT, TREE)


class CapacityPolicy(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.file = Path(temporary.name) / "capacity.json"
        self.policy = dict(capacity.CAPACITY)

    def load(self, value):
        self.file.write_text(json.dumps(value))
        return capacity.load_capacity(self.file)

    def test_policy_file_and_consumers_share_the_loaded_dictionary(self):
        configured = Path(capacity.__file__).with_name("capacity.json")
        self.assertEqual(self.policy, json.loads(configured.read_text()))
        self.assertEqual(self.load(self.policy), self.policy)
        self.assertIs(source.CAPACITY, capacity.CAPACITY)
        self.assertIs(activate.CAPACITY, capacity.CAPACITY)

    def test_rejects_malformed_json_and_non_object_roots(self):
        for text in ("", "{", "{} trailing", "{bad: 1}"):
            with self.subTest(text=text):
                self.file.write_text(text)
                with self.assertRaises(ValueError):
                    capacity.load_capacity(self.file)
        for value in (None, True, 1, "policy", [], list(self.policy.items())):
            with self.subTest(root=value), self.assertRaises(ValueError):
                self.load(value)

    def test_rejects_every_missing_field_and_unknown_field(self):
        for key in self.policy:
            with self.subTest(missing=key), self.assertRaises(ValueError):
                self.load({k: v for k, v in self.policy.items() if k != key})
        with self.assertRaises(ValueError):
            self.load(dict(self.policy, unexpected=1))

    def test_rejects_duplicate_fields_even_when_values_agree(self):
        encoded = json.dumps(self.policy)
        for key, value in self.policy.items():
            for repeated in (value, value + 1):
                with self.subTest(field=key, repeated=repeated):
                    self.file.write_text(encoded[:-1] + f', "{key}": {repeated}' + "}")
                    with self.assertRaises(ValueError):
                        capacity.load_capacity(self.file)

    def test_every_field_requires_a_positive_integer_and_rejects_booleans(self):
        for key in self.policy:
            for value in (0, -1, True, False, 1.5, "1", None, [], {}, float("inf"), float("nan")):
                with self.subTest(field=key, value=value), self.assertRaises(ValueError):
                    self.load({**self.policy, key: value})

    def test_coherent_policy_boundaries_are_inclusive(self):
        policy = dict(self.policy, compressed_bytes=12289, runtime_bytes=1, entries=2, tar_bytes=12289)
        self.assertEqual(self.load(policy), policy)
        with self.assertRaises(ValueError):
            self.load(dict(policy, compressed_bytes=policy["tar_bytes"] + 1))
        with self.assertRaises(ValueError):
            self.load(dict(policy, runtime_bytes=2))
        with self.assertRaises(ValueError):
            self.load(dict(policy, entries=3))

    def test_js_safe_integer_limit_rejects_one_over_for_every_field(self):
        maximum = 2 ** 53 - 1
        for key in self.policy:
            with self.subTest(field=key, boundary="one-over"), self.assertRaises(ValueError):
                self.load({**self.policy, key: maximum + 1})
        safe = {key: 1 for key in self.policy}
        safe["tar_bytes"] = maximum
        for key in ("compressed_bytes", "tar_bytes", "metadata_bytes", "transfer_seconds"):
            with self.subTest(field=key, boundary="maximum"):
                policy = {**safe, key: maximum}
                self.assertEqual(self.load(policy), policy)
        for values in (dict(runtime_bytes=maximum - 1024 - 10240),
                       dict(entries=(maximum - 1 - 10240) // 1024)):
            with self.subTest(coherent=values):
                policy = {**safe, **values}
                self.assertEqual(self.load(policy), policy)


class SourceCapacity(PackageFixture):
    def test_source_accepts_growth_past_700kib_and_1mib_with_tar_past_8mib(self):
        for entropy_bytes, former_limit in ((768 * KIB, 700 * KIB), (1152 * KIB, MIB)):
            with self.subTest(entropy_bytes=entropy_bytes):
                files = growth_files(entropy_bytes)
                body = self.package(self.prepare(files))
                self.assertGreater(len(body), former_limit)
                self.assertGreater(len(gzip.decompress(body)), 8 * MIB)
                self.assertLessEqual(len(body), capacity.CAPACITY["compressed_bytes"])
                self.assertEqual(body, pack(files))

    def test_all_packaging_budgets_accept_exactly_and_reject_one_unit_over(self):
        files = runtime_files()
        rows = self.prepare(files)
        expected = pack(files)
        usage = dict(compressed_bytes=len(expected), tar_bytes=len(gzip.decompress(expected)),
                     runtime_bytes=sum(map(len, files.values())), entries=len(files))
        messages = dict(compressed_bytes="bundle too large", tar_bytes="runtime tar size limit",
                        runtime_bytes="runtime size limit", entries="runtime file count limit")
        for key, size in usage.items():
            with self.subTest(budget=key, boundary="exact"), patch.dict(capacity.CAPACITY, {key: size}):
                self.assertEqual(self.package(rows), expected)
            with self.subTest(budget=key, boundary="one-over"), patch.dict(capacity.CAPACITY, {key: size - 1}):
                with self.assertRaisesRegex(RuntimeError, messages[key]):
                    self.package(rows)

    def test_manifest_and_archive_order_do_not_change_path_order_or_compression(self):
        files = runtime_files()
        files["apps/console/public/a-large.txt"] = b"a" * 4000
        files["apps/console/public/z-small.txt"] = b"z"
        rows = self.prepare(dict(reversed(list(files.items()))))
        expected = pack(files)
        payload = gzip.decompress(expected)
        for order in (rows["tree"], list(reversed(rows["tree"])),
                      sorted(rows["tree"], key=lambda row: row["size"])):
            with self.subTest(order=[row["path"] for row in order]):
                with patch.object(source, "tar_payload", wraps=source.tar_payload) as tar, \
                        patch.object(source.gzip, "compress", wraps=gzip.compress) as compress:
                    result = self.package(dict(rows, tree=order))
                self.assertEqual(result, expected)
                tar.assert_called_once()
                self.assertEqual([name for name, _, _ in tar.call_args.args[0]], sorted(files))
                compress.assert_called_once_with(payload, mtime=0)
                with tarfile.open(fileobj=io.BytesIO(payload), mode="r:") as archive:
                    self.assertEqual(archive.getnames(), sorted(files))

    def test_compressed_overflow_never_reorders_or_retries_with_stronger_compression(self):
        files = growth_files(768 * KIB)
        rows = self.prepare(files)
        payload = gzip.decompress(pack(files))
        with patch.dict(capacity.CAPACITY, compressed_bytes=len(pack(files)) - 1), \
                patch.object(source, "tar_payload", wraps=source.tar_payload) as tar, \
                patch.object(source.gzip, "compress", wraps=gzip.compress) as compress:
            with self.assertRaisesRegex(RuntimeError, "bundle too large"):
                self.package(rows)
        tar.assert_called_once()
        self.assertEqual([name for name, _, _ in tar.call_args.args[0]], sorted(files))
        compress.assert_called_once_with(payload, mtime=0)

    def test_larger_budget_keeps_git_blob_verification(self):
        rows = self.prepare(runtime_files())
        rows["tree"][0]["sha"] = "0" * 40
        with self.assertRaisesRegex(RuntimeError, "Git blob identity mismatch"):
            self.package(rows)


class ActivationCapacity(PackageFixture):
    def test_all_activation_budgets_accept_exactly_and_reject_one_unit_over(self):
        files = runtime_files()
        body = self.package(self.prepare(files))
        bundle = self.root / "runtime.tgz"
        bundle.write_bytes(body)
        release = dict(sha=COMMIT, tree=TREE, sha256=hashlib.sha256(body).hexdigest())
        usage = dict(compressed_bytes=len(body), tar_bytes=len(gzip.decompress(body)),
                     runtime_bytes=sum(map(len, files.values())), entries=len(files))
        reasons = dict(compressed_bytes="file-too-large", tar_bytes="archive-size",
                       runtime_bytes="runtime-size", entries="archive-path")
        for key, size in usage.items():
            with self.subTest(budget=key, boundary="exact"), patch.dict(capacity.CAPACITY, {key: size}):
                target = self.root / (key + "-exact")
                hashes = activate.unpack(bundle, release, target)
                self.assertEqual(hashes, {name: hashlib.sha256(data).digest() for name, data in files.items()})
                for name, data in files.items():
                    self.assertEqual((target / name).read_bytes(), data)
            with self.subTest(budget=key, boundary="one-over"), patch.dict(capacity.CAPACITY, {key: size - 1}):
                with self.assertRaisesRegex(activate.Refused, reasons[key]):
                    activate.unpack(bundle, release, self.root / (key + "-over"))
        self.assertEqual(bundle.read_bytes(), body)

    def test_expanded_tar_one_byte_over_is_rejected_before_writing_runtime(self):
        body = self.package(self.prepare(runtime_files()))
        payload = gzip.decompress(body)
        oversized = gzip.compress(payload + b"\0", mtime=0)
        bundle = self.root / "runtime.tgz"
        bundle.write_bytes(oversized)
        release = dict(sha=COMMIT, sha256=hashlib.sha256(oversized).hexdigest())
        target = self.root / "target"
        with patch.dict(capacity.CAPACITY, tar_bytes=len(payload)):
            with self.assertRaisesRegex(activate.Refused, "archive-size"):
                activate.unpack(bundle, release, target)
        self.assertFalse(target.exists())

    def test_larger_budget_still_rejects_bundle_digest_mismatch_before_writing(self):
        body = self.package(self.prepare(runtime_files()))
        bundle = self.root / "runtime.tgz"
        bundle.write_bytes(body)
        target = self.root / "target"
        with self.assertRaisesRegex(activate.Refused, "digest"):
            activate.unpack(bundle, dict(sha=COMMIT, sha256="0" * 64), target)
        self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
