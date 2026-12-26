#!/bin/sh
# Render an audited GitOps tree without any live cluster access.
set -eu
rev=${1:?full GitOps revision}
out=${2:?empty target}
test "$(git rev-parse --verify "$rev^{commit}")" = "$rev"
test ! -e "$out"
mkdir -p "$out/hub-preview/templates" "$out/src"
git archive "$rev" deploy/test | tar xf - -C "$out/src"
kubectl kustomize "$out/src/deploy/test" > "$out/hub-preview/templates/runtime.yaml"
python3 - "$out" "$rev" <<'PY'
from pathlib import Path
import sys, yaml, hashlib, base64, tarfile, gzip, io
root, rev = Path(sys.argv[1]), sys.argv[2]
chart = root / "hub-preview"
content = (chart / "templates/runtime.yaml").read_text()
if "{{" in content: raise ValueError("template delimiters in rendered manifests")
cm,dep = list(yaml.safe_load_all(content))
assert [cm["kind"],dep["kind"]]==["ConfigMap","Deployment"]
assert {item["metadata"]["namespace"] for item in (cm,dep)} == {"healing-hub-test"}
assert dep["metadata"]["name"]=="healing-hub"
assert dep["spec"]["template"]["spec"]["volumes"][0]["configMap"]["name"]==cm["metadata"]["name"]
assert hashlib.sha256(base64.b64decode(cm["binaryData"]["runtime.tgz"])).hexdigest()==dep["spec"]["template"]["metadata"]["annotations"]["hub.source/sha256"]
(chart / "Chart.yaml").write_text("apiVersion: v2\nname: hub-preview\nversion: 0.1.0-g"+rev[:12]+"\n")
buf=io.BytesIO()
with tarfile.open(fileobj=buf,mode="w") as archive:
    for path in [chart/"Chart.yaml",chart/"templates/runtime.yaml"]:
        data=path.read_bytes()
        info=tarfile.TarInfo(str(path.relative_to(root)))
        info.size=len(data)
        archive.addfile(info,io.BytesIO(data))
raw=gzip.compress(buf.getvalue(),mtime=0)
(root/"chart.tgz").write_bytes(raw)
print(hashlib.sha256(raw).hexdigest())
PY
