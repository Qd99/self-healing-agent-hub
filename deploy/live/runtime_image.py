"""Publish a verified Hub bundle as an OCI image for a read-only image volume."""
import hashlib
import io
import json
import re
import tarfile
from contextlib import contextmanager
from http.client import HTTPConnection, HTTPException, HTTPResponse
from typing import Iterator

from source import check
from capacity import CAPACITY


_REGISTRY = "127.0.0.1:30500"
_REPO = "/v2/healing-hub/runtime"
_BLOBS = _REPO + "/blobs/"
_UPLOADS = _BLOBS + "uploads/"
_MANIFESTS = _REPO + "/manifests/"
_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
_BINARY = "application/octet-stream"


def _digest(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def _json(value: dict) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def _image(raw: bytes, expected_hash: str) -> tuple[bytes, bytes, bytes]:
    check(isinstance(raw, bytes) and 0 < len(raw) <= CAPACITY["compressed_bytes"], "invalid runtime size or type")
    check(isinstance(expected_hash, str) and re.fullmatch("[0-9a-f]{64}", expected_hash),
          "invalid runtime hash")
    check(hashlib.sha256(raw).hexdigest() == expected_hash, "runtime hash mismatch")

    # The bundle is already compressed. An uncompressed layer has the same digest and diff ID.
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        entry = tarfile.TarInfo("runtime.tgz")
        entry.size = len(raw)
        entry.mode = 0o444
        tar.addfile(entry, io.BytesIO(raw))
    layer = output.getvalue()
    layer_digest = _digest(layer)
    config = _json({
        "architecture": "amd64",
        "os": "linux",
        "rootfs": {"type": "layers", "diff_ids": [layer_digest]},
    })
    manifest = _json({
        "schemaVersion": 2,
        "mediaType": _MANIFEST,
        "config": {"mediaType": "application/vnd.oci.image.config.v1+json",
                   "digest": _digest(config), "size": len(config)},
        "layers": [{"mediaType": "application/vnd.oci.image.layer.v1.tar",
                    "digest": layer_digest, "size": len(layer)}],
    })
    return config, layer, manifest


def manifest_digest(raw: bytes, expected_hash: str) -> str:
    """Predict the immutable image reference without accessing the registry."""
    return _digest(_image(raw, expected_hash)[2])


@contextmanager
def _request(method: str, path: str, media: str = _BINARY,
             body: bytes | None = None) -> Iterator[HTTPResponse]:
    # Direct HTTPConnection ignores environment proxies and never follows redirects.
    connection = HTTPConnection(_REGISTRY, timeout=CAPACITY["transfer_seconds"])
    connection.set_debuglevel(0)
    try:
        header = "Accept" if method == "GET" else "Content-Type"
        connection.request(method, path, body, {header: media})
        with connection.getresponse() as response:
            yield response
    except (OSError, HTTPException, ValueError):
        raise RuntimeError("runtime registry transport error") from None
    finally:
        connection.close()


def _present(path: str, data: bytes, media: str = _BINARY) -> bool:
    with _request("GET", path, media) as response:
        check(response.getheader("Location") is None, "unexpected registry location")
        if response.status == 404:
            return False
        check(response.status == 200, f"runtime registry GET failed ({response.status})")
        if media == _MANIFEST:
            check(response.headers.get_content_type() == _MANIFEST, "invalid registry manifest type")
        check(response.getheader("Docker-Content-Digest") in (None, _digest(data)),
              "registry digest mismatch")
        check(response.length in (None, len(data)) and response.read(len(data) + 1) == data,
              "registry content mismatch")
        return True


def _upload_path(digest: str) -> str:
    with _request("POST", _UPLOADS) as response:
        check(response.status == 202, f"runtime registry POST failed ({response.status})")
        location = response.getheader("Location", "").removeprefix("http://" + _REGISTRY)
        # Preserve Distribution's opaque state verbatim. Only we may supply the digest.
        check(re.fullmatch(re.escape(_UPLOADS) + r"[A-Za-z0-9][A-Za-z0-9._~-]*"
                           r"(?:\?_state=[A-Za-z0-9._~-]+(?:=|%3[Dd]){0,2})?", location),
              "invalid registry upload location")
        return location + ("&" if "?" in location else "?") + "digest=" + digest


def _put(path: str, target: str, data: bytes, media: str = _BINARY) -> None:
    with _request("PUT", path, media, data) as response:
        check(response.status == 201, f"runtime registry PUT failed ({response.status})")
        location = response.getheader("Location")
        if location is not None:
            resource = location.removeprefix("http://" + _REGISTRY)
            check(resource == target or (media == _MANIFEST and resource == path),
                  "unexpected registry location")
        check(response.getheader("Docker-Content-Digest") in (None, _digest(data)),
              "registry digest mismatch")
    check(_present(target, data, media), "registry object missing after upload")


def publish(raw: bytes, expected_hash: str) -> str:
    """Return the verified manifest digest, writing only missing objects."""
    config, layer, manifest = _image(raw, expected_hash)
    digest = _digest(manifest)
    tag = _MANIFESTS + "sha256-" + expected_hash
    target = _MANIFESTS + digest
    tagged = _present(tag, manifest, _MANIFEST)
    for blob in (config, layer):
        blob_digest = _digest(blob)
        path = _BLOBS + blob_digest
        if not _present(path, blob):
            _put(_upload_path(blob_digest), path, blob)
    if tagged:
        check(_present(target, manifest, _MANIFEST), "registry manifest missing")
    else:
        _put(tag, target, manifest, _MANIFEST)
        check(_present(tag, manifest, _MANIFEST), "registry tag missing after upload")
    return digest
