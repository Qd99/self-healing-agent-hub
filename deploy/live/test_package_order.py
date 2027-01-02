"""Capacity growth must preserve deterministic verified release files."""
import gzip
import hashlib
import io
from pathlib import Path
import random
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import activate
import source


COMMIT = "1" * 40
TREE = "2" * 40


def fixture(repeat=True):
    rng = random.Random(392)
    files = {name: name.encode() for name in sorted(source.EXAMPLES)}
    files.update({name: name.encode() for name in (
        "apps/console/public/index.html", "apps/console/public/app.js",
        "apps/healing-hub/src/index.mjs", "packages/framework/src/lib.mjs",
        "packages/contract/src/console.mjs")})
    for ext in ("css", "js", "html"):
        block = rng.randbytes(24000)
        for n in range(12):
            files[f"apps/console/public/example{n:02}.{ext}"] = block if repeat else rng.randbytes(24000)
    return files


def pack(files, prefix=""):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", pax_headers={"comment": COMMIT}) as tar:
        for name, data in sorted(files.items()):
            item = tarfile.TarInfo(prefix + name)
            item.mode = 0o755 if name.endswith("/index.mjs") else 0o644
            item.size = len(data)
            tar.addfile(item, io.BytesIO(data))
    return gzip.compress(buffer.getvalue(), mtime=0)


def manifest(files):
    rows = []
    for name, data in files.items():
        oid = hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()
        mode = "100755" if name.endswith("/index.mjs") else "100644"
        rows.append(dict(type="blob", sha=oid, size=len(data), mode=mode, path=name))
    return dict(tree=rows, truncated=False, sha=TREE)


class OrderTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.input = self.root / "source.tgz"

    def build(self, files, rows):
        self.input.write_bytes(pack(files, f"self-healing-agent-hub-{COMMIT}/"))
        return source.package(self.input, rows, COMMIT, TREE)

    def test_growth_preserves_verified_files_modes_and_determinism(self):
        files = fixture()
        self.assertGreater(len(pack(files)), 700 * 1024)
        rows = manifest(files)
        body = self.build(files, rows)
        self.assertEqual(body, pack(files))
        rows["tree"].reverse()
        self.assertEqual(body, self.build(files, rows))
        blob = self.root / "release.tgz"
        blob.write_bytes(body)
        release = dict(sha=COMMIT, sha256=hashlib.sha256(body).hexdigest())
        target = self.root / "runtime"
        hashes = activate.unpack(blob, release, target)
        self.assertEqual(hashes, {k: hashlib.sha256(v).digest() for k, v in files.items()})
        for name, data in files.items():
            self.assertEqual((target / name).read_bytes(), data)
            self.assertEqual((target / name).stat().st_mode & 0o777,
                             0o755 if name.endswith("/index.mjs") else 0o644)

    def test_unchanged_when_already_fits(self):
        files = {k: v[:20] for k, v in fixture().items()}
        self.assertEqual(self.build(files, manifest(files)), pack(files))

    def test_still_rejects_oversize_and_bad_blob(self):
        files = fixture(False)
        rows = manifest(files)
        with patch.dict(source.CAPACITY, compressed_bytes=len(pack(files)) - 1):
            with self.assertRaisesRegex(RuntimeError, "bundle too large"):
                self.build(files, rows)
        rows["tree"][-1]["sha"] = "0" * 40
        with self.assertRaisesRegex(RuntimeError, "Git blob identity mismatch"):
            self.build(files, rows)
