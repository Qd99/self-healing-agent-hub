"""Stage a checked main tree, never a developer working copy."""
import gzip
import hashlib
import io
import json
import re
import subprocess
import tarfile
from pathlib import Path
from capacity import CAPACITY, report_usage

REPO = "Qd99/self-healing-agent-hub"
ROOT = Path(__file__).resolve().parent
GATES = ["npm ci --ignore-scripts --no-audit --no-fund", "npm run lint",
         "node scripts/generate-contract.mjs --check", "npm run build",
         "Exercise paired behavior gate offline", "npm test"]
PATHS = ("apps/console/public/", "apps/healing-hub/src/", "packages/contract/src/",
         "packages/framework/src/")
EXAMPLES = {"configs/healing-config.example.json", "configs/healing-rules.example.json"}


def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def github(path):
    response = subprocess.run(["gh","api",f"repos/{REPO}/{path}"],capture_output=True,timeout=65)
    check(response.returncode == 0, "GitHub API unavailable")
    return json.loads(response.stdout)


def head():
    sha = github("git/ref/heads/main")["object"]["sha"]
    check(re.fullmatch("[0-9a-f]{40}",sha),"invalid source ref")
    return sha


def gate(sha):
    run=github(f"actions/workflows/hub-ci.yml/runs?branch=main&event=push&head_sha={sha}&per_page=1")["workflow_runs"]
    check(run and run[0]["head_sha"]==sha and run[0]["conclusion"]=="success" and
          run[0]["head_branch"]=="main" and run[0]["event"]=="push","main CI not green")
    jobs=github(f"actions/runs/{run[0]['id']}/jobs")["jobs"]
    job=next((j for j in jobs if j["name"]=="Hub verification" and j["head_sha"]==sha),None)
    check(job and job["conclusion"]=="success","verification not green")
    passed={s["name"].removeprefix("Run ") for s in job["steps"] if s["conclusion"]=="success"}
    check(set(GATES)<=passed,"incomplete verification")
    return run[0]["id"]


def tar_payload(files, sha):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w", pax_headers={"comment": sha}) as output:
        for name, mode, data in files:
            item = tarfile.TarInfo(name)
            item.size = len(data)
            item.mode = mode
            output.addfile(item, io.BytesIO(data))
    return out.getvalue()


def package(archive, manifest, sha, tree):
    check(manifest["tree"] and manifest["sha"]==tree and not manifest["truncated"],"incomplete tree")
    wanted={row["path"]:row for row in manifest["tree"] if row["type"]!="tree"
            and (row["path"].startswith(PATHS) or row["path"] in EXAMPLES)}
    check(EXAMPLES.union({"apps/console/public/index.html","apps/healing-hub/src/index.mjs"})<=wanted.keys(),
          "missing runtime files")
    check(len(wanted) <= CAPACITY["entries"], "runtime file count limit")
    runtime_bytes = sum(item.get("size", 0) for item in wanted.values())
    check(runtime_bytes <= CAPACITY["runtime_bytes"], "runtime size limit")
    files = []
    with tarfile.open(archive,"r:gz") as source:
        check(source.pax_headers.get("comment")==sha,"archive commit mismatch")
        prefix="self-healing-agent-hub-"+sha+"/"
        for name,row in sorted(wanted.items()):
            check(re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*(/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*",name),
                  "invalid runtime path")
            src=source.getmember(prefix+name)
            check(src.isfile() and src.size==row["size"] and row["mode"] in ("100644","100755"),
                  "nonregular runtime file")
            data=source.extractfile(src).read()
            check(hashlib.sha1(b"blob "+str(len(data)).encode()+b"\0"+data).hexdigest()==row["sha"],
                  "Git blob identity mismatch")
            files.append((name, int(row["mode"][-3:], 8), data))
    payload = tar_payload(files, sha)
    check(len(payload) <= CAPACITY["tar_bytes"], "runtime tar size limit")
    result = gzip.compress(payload, mtime=0)
    check(len(result) <= CAPACITY["compressed_bytes"], "bundle too large")
    report_usage(len(result), len(payload), runtime_bytes, len(files))
    return result


def candidate(sha):
    commit=github("git/commits/"+sha)
    check(commit["sha"]==sha,"commit changed")
    tree=commit["tree"]["sha"]
    check(re.fullmatch("[a-f0-9]{40}",tree),"tree hash invalid")
    folder=ROOT/"snapshots"/sha
    folder.mkdir(mode=0o700,parents=True,exist_ok=True)
    source=folder/"source.tgz"
    if not source.exists():
        part=source.with_suffix(".part")
        subprocess.run(["curl","-fsS","--max-time","220","--max-filesize","40000000",
                        "-o",str(part),f"https://codeload.github.com/{REPO}/tar.gz/{sha}"],check=True,timeout=230)
        part.replace(source)
    manifest=github(f"git/trees/{tree}?recursive=1")
    bundle=package(source,manifest,sha,tree)
    (folder/"input.tgz").write_bytes(bundle)
    return {"sha":sha,"tree":tree,"sha256":hashlib.sha256(bundle).hexdigest()}
