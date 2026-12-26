"""Offline only. Requires PyYAML, Node 24.11.1, git and sha256sum."""
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import xml.etree.ElementTree as ET
import yaml

here = Path(__file__).resolve().parent
root = here.parents[1]
job = ET.fromstring(sp.check_output([sys.executable, here / 'job.py']))
script = (here / 'Jenkinsfile').read_text()
assert job.findtext('definition/script') == script
assert job.findtext('definition/sandbox') == 'true'
assert len(job.find('triggers')) == 0
assert job.find('properties')[0].tag.endswith('.DisableConcurrentBuildsJobProperty')
assert 'Cause$UserIdCause' in script and 'node(POD_LABEL)' in script
pod = yaml.safe_load(script.split("'''")[1])['spec']
assert not pod['automountServiceAccountToken'] and 'volumes' not in pod
for container in pod['containers']:
    assert container['securityContext']['capabilities']['drop'] == ['ALL']
    assert 'limits' in container['resources'] and 'volumeMounts' not in container
shell = script.split("'''")[3]
steps = yaml.safe_load((root / '.github/workflows/hub-ci.yml').read_text())['jobs']['verify']['steps']
commands = [step['run'].splitlines()[0] for step in steps if 'run' in step]
assert [line for line in shell.splitlines() if line.startswith(('npm ', 'node scripts/'))] == commands
assert script.split("archiveArtifacts artifacts: '")[1].split("'")[0].split(',') == [
    'SHA', 'TREE', 'PACKAGER_SHA', 'behavior.json', 'release/deploy.yaml', 'release/runtime.tgz', 'SHA256SUMS']
sp.run(['sh', '-n'], input=shell, text=True, check=True)
with tempfile.TemporaryDirectory(dir=here) as tmp:
    work = Path(tmp)
    env = dict(PATH=f"{work}:{os.environ['PATH']}", HOME=tmp, GIT_ALLOW_PROTOCOL='file')
    def stub(name, body):
        path = work / name
        path.write_text('#!/bin/sh\nset -eu\n' + body)
        path.chmod(0o700)
    stub('git', """case "$1" in
    clone) test -d hub ;;
    rev-parse) echo 4610951 ;;
    show) cat "$HOME/fixture" ;;
    diff|fetch) ;;
    *) exit 99 ;;
esac""")
    stub('npm', """case "$*" in
    "run eval:gate"*) node "$SOURCE/scripts/behavior-eval.mjs" --self-test --report "$RUNNER_TEMP/behavior.json" ;;
    test) if [ "$CASE" = fail ]; then exit 42; fi ;;
esac""")
    env['SOURCE'] = str(root)
    (work / 'fixture').write_text("""
import fs from 'node:fs'
const [sha, out] = process.argv.slice(2)
if (sha !== '4610951' || fs.readdirSync(out).length) process.exit(3)
fs.writeFileSync(out+'/deploy.yaml', sha)
if (process.env.CASE === 'link') fs.symlinkSync('deploy.yaml',out+'/runtime.tgz')
else fs.writeFileSync(out+'/runtime.tgz', sha)
if (process.env.CASE === 'extra') fs.writeFileSync(out+'/.hidden',sha)
""")
    for case in ['ok', 'fail', 'extra', 'link']:
        run = work / case
        (run / 'hub/scripts').mkdir(parents=True)
        (run / 'hub/scripts/generate-contract.mjs').touch()
        result = sp.run(['sh', '-c', shell],
                        cwd=run, env=dict(env, CASE=case), capture_output=True, text=True)
        assert (result.returncode == 0) == (case == 'ok'), result.stderr
        if case == 'fail':
            assert result.returncode == 42 and not (run / 'release').exists()
        if case == 'ok':
            sp.run(['sha256sum', '-c', 'SHA256SUMS'], cwd=run, check=True)
        print(case, result.returncode)
