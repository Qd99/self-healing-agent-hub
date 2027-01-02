#!/usr/bin/env python3
import base64, hashlib, os, pathlib, sys
raw = pathlib.Path(os.environ["HUB_ARCHIVE"]).read_bytes()
manifest = sys.stdin.read()
if (hashlib.sha256(raw).hexdigest() != os.environ["HUB_DIGEST"] or len(raw) > 620000
        or manifest.count("HUB_VERIFIED_ARCHIVE") != 1):
    sys.exit("Unverified archive or chart")
sys.stdout.write(manifest.replace("HUB_VERIFIED_ARCHIVE",base64.b64encode(raw).decode()))
