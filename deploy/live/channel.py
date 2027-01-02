"""The cluster publishes the release decision. Only the host owns live data."""
import base64
import gzip
import hashlib
import io
import json
import subprocess
import runtime_image
import tarfile
import tempfile
from source import ROOT, check
from capacity import CAPACITY

NAME = "healing-hub-live"


def kube(kind, name, ns=NAME):
    raw = subprocess.run(["kubectl","get",kind,name,"-n",ns,"--ignore-not-found",
                          "--request-timeout=12s","-o","json"],capture_output=True,timeout=16,check=True)
    return json.loads(raw.stdout or b"{}")


def chart(decision):
    tag = f'1.0.{decision["build"]}-g{decision["sha"][:12]}' if decision else "0.0.0"
    files={"Chart.yaml":{"apiVersion":"v2","name":"hub-release","type":"application","version":tag},
           "templates/release.yaml":{"apiVersion":"v1","kind":"ConfigMap",
           "metadata":{"name":"hub-approved","namespace":NAME},
           "data":{"release.json":json.dumps(decision,sort_keys=True)}}}
    buf=io.BytesIO()
    with tarfile.open(fileobj=buf,mode="w") as tar:
        for path,content in files.items():
            raw=json.dumps(content).encode()
            item=tarfile.TarInfo("hub-release/"+path)
            item.size=len(raw)
            tar.addfile(item,io.BytesIO(raw))
    return tag,gzip.compress(buf.getvalue(),mtime=0)


def publish(candidate,decision,dry=False):
    bundle=ROOT/"snapshots"/candidate["sha"]/"input.tgz"
    raw_bundle=bundle.read_bytes()
    digest=runtime_image.manifest_digest(raw_bundle,candidate["sha256"])
    reference="127.0.0.1:30500/healing-hub/runtime@"+digest
    if not dry:
        check(runtime_image.publish(raw_bundle,candidate["sha256"])==digest,"registry image mismatch")
    tag,raw=chart(decision)
    capacity_json = json.dumps(CAPACITY, sort_keys=True, separators=(",", ":"))
    capacity_hash = hashlib.sha256(capacity_json.encode()).hexdigest()
    values={"runtimeDigest":digest,"approved":bool(decision),"bundle":candidate["sha256"],"chartHash":hashlib.sha256(raw).hexdigest(),
            "chartData":base64.b64encode(raw).decode(),"tag":tag,
            "capacityJson":capacity_json,"capacityHash":capacity_hash}
    if not dry:
        deployment=kube("deployment","hub-packages")
        meta=deployment.get("spec",{}).get("template",{}).get("metadata",{}).get("annotations",{})
        volumes=deployment.get("spec",{}).get("template",{}).get("spec",{}).get("volumes",[])
        status=deployment.get("status",{})
        generation=deployment.get("metadata",{}).get("generation")
        replicas=deployment.get("spec",{}).get("replicas",1)
        ready=(generation and status.get("observedGeneration")==generation and replicas>0 and
               all(status.get(key)==replicas for key in ("updatedReplicas","readyReplicas","availableReplicas","replicas")))
        if (ready and meta.get("hub.release/bundle")==values["bundle"] and meta.get("hub.release/chart")==values["chartHash"]
            and meta.get("hub.release/capacity") == capacity_hash
            and any(v.get("name")=="runtime" and v.get("image",{}).get("reference")==reference for v in volumes)):
            return
    with tempfile.NamedTemporaryFile(mode="w") as f:
        json.dump(values,f)
        f.flush()
        cmd=[str(ROOT/"helm"),"upgrade","--install",NAME,str(ROOT/"chart"),"-n","argocd",
             "-f",f.name,"--skip-crds","--history-max","4",
             "--wait","--atomic","--timeout","4m"]
        if dry: cmd.extend(["--dry-run=server","--hide-secret"])
        proc=subprocess.run(cmd,
                            capture_output=True,timeout=530)
        if proc.returncode:
            raise RuntimeError("Helm failed: "+proc.stderr.decode(errors="replace")[:230])
        if dry:
            for row in proc.stdout.decode().splitlines():
                if row.startswith(("kind:", "  namespace:", "  name:","    targetRevision:")):print(row)
        print("Hub source release",tag,values["bundle"])


def synced(decision):
    app=kube("application",NAME,"argocd")
    status=app.get("status",{})
    sync=status.get("sync",{})
    tag,_=chart(decision)
    spec=app.get("spec",{})
    source={"chart":"hub-release","repoURL":"http://hub-packages.healing-hub-live.svc:8080","targetRevision":tag}
    dest={"namespace":NAME,"server":"https://kubernetes.default.svc"}
    if (spec.get("project")!=NAME or spec.get("source")!=source or spec.get("destination")!=dest
       or sync.get("comparedTo")!={"source":source,"destination":dest}
       or status.get("operationState",{}).get("syncResult",{}).get("revision")!=tag
       or sync.get("status")!="Synced"
       or sync.get("revision")!=tag or status.get("health",{}).get("status")!="Healthy"
       or status.get("operationState",{}).get("phase")!="Succeeded"):return False
    cm=kube("configmap","hub-approved")
    return json.loads(cm.get("data",{}).get("release.json","null"))==decision
