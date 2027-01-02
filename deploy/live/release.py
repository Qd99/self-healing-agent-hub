#!/usr/bin/env python3
"""Reconcile GitHub main → Jenkins artifact → Argo CD decision → one local Hub."""
import argparse
import base64
import fcntl
import hashlib
import json
import os
import subprocess
import sys
import time
import tempfile
from pathlib import Path
from urllib.request import Request, build_opener, HTTPRedirectHandler, ProxyHandler
from capacity import CAPACITY
import activate
import channel
from source import ROOT, candidate, check, gate, head


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args):
        return None


def jenkins(path, *, bundle=None, expected_hash=None):
    auth=Path("/root/defect-pipeline/jenkins-api-token").read_text().strip()
    value=base64.b64encode(("pipeline-webhook:"+auth).encode()).decode()
    req=Request("http://10.43.213.26:8080/job/healing-hub-release/"+path,headers={"Authorization":"Basic "+value})
    limit = CAPACITY["compressed_bytes"] if bundle is not None else CAPACITY["metadata_bytes"]
    with build_opener(ProxyHandler({}),NoRedirect).open(req,timeout=CAPACITY["transfer_seconds"]) as r:
        check(r.status == 200, "invalid Jenkins response")
        if bundle is None:
            data = r.read(limit + 1)
            check(len(data) <= limit, "invalid Jenkins response")
            return data
        digest = hashlib.sha256()
        size = 0
        with tempfile.NamedTemporaryFile(dir=bundle.parent, prefix="verified-", delete=False) as output:
            pending = Path(output.name)
            try:
                while chunk := r.read(min(65536, limit - size + 1)):
                    size += len(chunk)
                    check(size <= limit, "Jenkins artifact too large")
                    digest.update(chunk)
                    output.write(chunk)
                check(size > 0 and digest.hexdigest() == expected_hash, "artifact mismatch")
                output.flush()
                pending.replace(bundle)
            finally:
                pending.unlink(missing_ok=True)


def artifact(c):
    params={"SOURCE_SHA":c["sha"],"TREE_SHA":c["tree"],"BUNDLE_SHA":c["sha256"]}
    api="api/json?tree=inQueue,builds[number,building,result,actions[parameters[name,value]]]{0,25}"
    job=json.loads(jenkins(api))
    for build in job["builds"]:
        values={p["name"]:p.get("value") for a in build["actions"] for p in a.get("parameters",[])}
        if values!=params:
            continue
        number=int(build["number"])
        if build["building"] or build["result"] is None:
            print("building",number)
            return None
        check(build["result"]=="SUCCESS","Jenkins rejected candidate; inspect and explicitly retry")
        url=f"{number}/artifact/"
        check(json.loads(jenkins(url+"release.json"))==c,"receipt mismatch")
        jenkins(url+"runtime.tgz", bundle=ROOT/"snapshots"/c["sha"]/"verified.tgz",
                expected_hash=c["sha256"])
        return number
    if not job["inQueue"] and not any(row["building"] for row in job["builds"]):
        subprocess.run(["bash",ROOT/"devops-live.sh","build","trigger","healing-hub-release",
                       *(f"{key}={val}" for key,val in params.items())],check=True,timeout=100)
    print("waiting for Jenkins")
    return None


def save(file,value):
    tmp=file.with_suffix(".new")
    tmp.write_text(json.dumps(value,sort_keys=True)+"\n")
    tmp.replace(file)


def promote(c,decision):
    check(gate(c["sha"])==decision["ci"] and head()==c["sha"],"GitHub changed")
    channel.publish(c,decision)
    save(ROOT/"channel.json",decision)
    for _ in range(45):
        if channel.synced(decision):
            print("Argo CD synced",decision,flush=True)
            return True
        time.sleep(6)
    print("waiting for Argo CD")
    return False


def assert_target(sha,decision):
    check(sha==decision["sha"] and gate(sha)==decision["ci"] and channel.synced(decision)
          and head()==sha,"stale release decision")


def switch(c,decision):
    bundle=ROOT/"snapshots"/c["sha"]/"verified.tgz"
    check(head()==c["sha"],"main moved")
    assert_target(c["sha"],decision)
    hold=ROOT/"HOLD"
    check(not hold.exists(),"operator hold")
    # Persist an interruption guard before any change to the live directory.
    hold.write_text(c["sha"]+"\n")
    output=subprocess.run([sys.executable,ROOT/"activate.py","--production-gate","--bundle",bundle,"--sha",c["sha"],
                           "--tree",c["tree"],"--digest",c["sha256"]],capture_output=True,text=True)
    result=json.loads(output.stdout)
    print(result,flush=True)
    if output.returncode:
        if result.get("reason") in {"worker-lease","runner-lease","live-drift","state-mismatch","production-gate"}:
            hold.unlink()
        raise RuntimeError("activation refused")
    check(result["status"] in {"activated","unchanged"},"no successful activation")
    save(ROOT/"last-success.json",dict(decision,activation=result))
    hold.unlink()


def reconcile(live):
    check(not (ROOT/"HOLD").exists(),"operator hold")
    sha=head()
    current=json.loads((activate.ROOT/activate.MANIFEST).read_text())
    if current.get("sha")==sha:
        approved=json.loads((ROOT/"channel.json").read_text())
        check(all(current[k]==approved[k] for k in ("sha","tree","sha256")),"manifest drift")
        check(channel.synced(approved),"unsynced channel")
        with tempfile.TemporaryDirectory() as d:
            files=activate.unpack(ROOT/"snapshots"/sha/"verified.tgz",current,Path(d))
            for path,expect in files.items():
                body = activate.read(activate.ROOT/path, CAPACITY["runtime_bytes"])
                check(hashlib.sha256(body).digest()==expect,"live file drift")
        print("already serving",sha)
        return
    ci=gate(sha)
    c=candidate(sha)
    print("validated source",c,ci,flush=True)
    previous=ROOT/"channel.json"
    channel.publish(c,json.loads(previous.read_text()) if previous.exists() else None)
    number=artifact(c)
    if number is None:
        return
    decision=dict(c,ci=ci,build=number)
    if promote(c,decision) and live:
        switch(c,decision)


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--live",action="store_true")
    parser.add_argument("--assert-target")
    args=parser.parse_args()
    os.umask(0o077)
    if args.assert_target:
        assert_target(args.assert_target,json.loads((ROOT/"channel.json").read_text()))
        sys.exit(0)
    with (ROOT/"controller.lock").open("a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if args.live:
            subprocess.run([sys.executable,ROOT/"activate.py","--recover"],check=True)
        reconcile(args.live)
