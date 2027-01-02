import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
import channel
import release as r


class Controller(unittest.TestCase):
    def setUp(self):
        self.tmp=TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        self.c={"sha":"1"*40,"tree":"2"*40,"sha256":"3"*64}
        self.d=dict(self.c,ci=81,build=42)
        self.tag=channel.chart(self.d)[0]
        self.src={"chart":"hub-release","repoURL":"http://hub-packages.healing-hub-live.svc:8080","targetRevision":self.tag}
        self.dest={"namespace":"healing-hub-live","server":"https://kubernetes.default.svc"}
        self.app={"spec":{"project":channel.NAME,"source":self.src,"destination":self.dest},
                  "status":{"sync":{"status":"Synced","revision":self.tag,"comparedTo":{"source":self.src.copy(),"destination":self.dest.copy()}},
                  "health":{"status":"Healthy"},"operationState":{"phase":"Succeeded","syncResult":{"revision":self.tag}}}}
        self.cm={"data":{"release.json":json.dumps(self.d)}}
        p=patch.object(channel,"kube",side_effect=lambda k,*a:self.app if k=="application" else self.cm)
        p.start()
        self.addCleanup(p.stop)

    def test_stale_argo_status(self):
        self.assertTrue(channel.synced(self.d))
        for field,key in [(self.src,"targetRevision"),(self.src,"repoURL"),(self.dest,"namespace"),
                          (self.app["status"]["operationState"]["syncResult"],"revision")]:
            old=field[key]
            field[key]="changed"
            self.assertFalse(channel.synced(self.d))
            field[key]=old

    def test_advance_during_gate(self):
        with patch.object(r,"ROOT",self.root),patch.object(r,"gate",return_value=81), \
             patch.object(r,"head",side_effect=[self.c["sha"],"4"*40]),patch.object(r.subprocess,"run") as run:
            with self.assertRaises(RuntimeError):r.switch(self.c,self.d)
            run.assert_not_called()

    def test_repeat_requires_matching_artifact_and_live_tree(self):
        r.save(self.root/r.activate.MANIFEST,self.c)
        r.save(self.root/"channel.json",self.d)
        with patch.object(r,"ROOT",self.root),patch.object(r.activate,"ROOT",self.root), \
             patch.object(r,"head",return_value=self.c["sha"]):
            with self.assertRaises((RuntimeError,OSError,ValueError,r.activate.Refused)):
                r.reconcile(True)

if __name__=="__main__":unittest.main()
