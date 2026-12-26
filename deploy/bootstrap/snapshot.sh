#!/bin/sh
# This Helm post-renderer only supplies the verified, immutable archive.
set -eu
: "${CHART_ARCHIVE:?Set CHART_ARCHIVE}"
: "${CHART_DIGEST:?Set CHART_DIGEST}"
python3 -c '
import base64, hashlib, os, pathlib, sys
raw = pathlib.Path(os.environ["CHART_ARCHIVE"]).read_bytes()
if hashlib.sha256(raw).hexdigest() != os.environ["CHART_DIGEST"] or len(raw)>650000:
    sys.exit("unexpected chart size or digest")
s = sys.stdin.read()
if s.count("PLACEHOLDER_HUB_CHART") != 1:
    sys.exit("expected exactly one chart")
sys.stdout.write(s.replace("PLACEHOLDER_HUB_CHART",base64.b64encode(raw).decode("ascii")))
'
