import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import channel
import runtime_image
from capacity import CAPACITY

class ImageDelivery(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.folder = Path(self.tmp.name)
        self.raw = b"isolated offline runtime marker"
        self.c = dict(sha="a"*40, tree="b"*40, sha256=hashlib.sha256(self.raw).hexdigest())
        self.d = dict(self.c, ci=100, build=19)
        self.digest = runtime_image.manifest_digest(self.raw, self.c["sha256"])
        self.file = self.folder / "snapshots" / self.c["sha"] / "input.tgz"
        self.file.parent.mkdir(parents=True)
        self.file.write_bytes(self.raw)
        for item in [
            patch.object(channel, "ROOT", self.folder),
            patch.object(channel, "kube", return_value={}),
            patch.object(runtime_image, "publish", return_value=self.digest),
            patch.object(channel.subprocess, "run", side_effect=self.helm),
        ]:
            item.start()
            self.addCleanup(item.stop)

    def helm(self, cmd, **kwargs):
        self.assertNotIn("--post-renderer", cmd)
        self.assertNotIn("HUB_ARCHIVE",kwargs.get("env",{}))
        values=json.loads(Path(cmd[cmd.index("-f")+1]).read_text())
        self.assertEqual(values["runtimeDigest"], self.digest)
        self.assertEqual(values["bundle"], self.c["sha256"])
        self.assertNotIn("runtime.tgz",str(values))
        self.assertLess(len(json.dumps(values)),4096)
        return channel.subprocess.CompletedProcess(cmd,0,stdout=b"")

    def test_content_verified_before_render_and_dry_runs_do_not_upload(self):
        channel.publish(self.c,self.d,True)
        runtime_image.publish.assert_not_called()
        channel.publish(self.c,self.d)
        runtime_image.publish.assert_called_once_with(self.raw,self.c["sha256"])
        self.file.write_bytes(b"wrong")
        with self.assertRaises(RuntimeError):channel.publish(self.c,self.d)
        self.assertEqual(channel.subprocess.run.call_count,2)

    def test_no_shortcut_without_pinned_volume(self):
        _,chart=channel.chart(self.d)
        policy = json.dumps(CAPACITY, sort_keys=True, separators=(",", ":"))
        old={"hub.release/bundle":self.c["sha256"],"hub.release/chart":hashlib.sha256(chart).hexdigest(),
             "hub.release/capacity":hashlib.sha256(policy.encode()).hexdigest()}
        pod={"metadata":{"annotations":old}}
        channel.kube.return_value={"metadata":{"generation":4},"spec":{"replicas":1,"template":pod},"status":{"observedGeneration":4,"availableReplicas":1,"readyReplicas":1,"updatedReplicas":1,"replicas":1}}
        channel.publish(self.c,self.d)
        self.assertEqual(channel.subprocess.run.call_count,1)
        pod["spec"]={"volumes":[{"name":"runtime","image":{"reference":"127.0.0.1:30500/healing-hub/runtime@"+self.digest}}]}
        channel.publish(self.c,self.d)
        self.assertEqual(channel.subprocess.run.call_count,1)
        old["hub.release/capacity"] = "stale"
        channel.publish(self.c,self.d)
        self.assertEqual(channel.subprocess.run.call_count,2)

    def test_refuse_wrong_digest_before_helm(self):
        runtime_image.publish.return_value="sha256:"+"0"*64
        with self.assertRaises(RuntimeError):channel.publish(self.c,self.d)
        channel.subprocess.run.assert_not_called()

    def test_no_runtime_in_configmap(self):
        manifest=(Path(__file__).parent/"chart/templates/source.yaml").read_text()
        self.assertNotIn("HUB_VERIFIED_ARCHIVE",manifest)
        self.assertNotIn("runtime.tgz:",manifest)
        self.assertIn("127.0.0.1:30500/healing-hub/runtime@",manifest)
        self.assertIn("/runtime/runtime.tgz",manifest)

    def test_reconcile_does_not_accept_a_failed_rollout(self):
        _,chart=channel.chart(self.d)
        pod={"metadata":{"annotations":{"hub.release/bundle":self.c["sha256"],"hub.release/chart":hashlib.sha256(chart).hexdigest()}},
             "spec":{"volumes":[{"name":"runtime","image":{"reference":"127.0.0.1:30500/healing-hub/runtime@"+self.digest}}]}}
        policy = json.dumps(CAPACITY, sort_keys=True, separators=(",", ":"))
        pod["metadata"]["annotations"]["hub.release/capacity"] = hashlib.sha256(policy.encode()).hexdigest()
        status={"observedGeneration":3,"availableReplicas":0,"readyReplicas":0,"updatedReplicas":1,"replicas":2}
        channel.kube.return_value={"metadata":{"generation":4},"spec":{"replicas":1,"template":pod},"status":status}
        channel.publish(self.c,self.d)
        self.assertEqual(channel.subprocess.run.call_count,1)
        status.update(availableReplicas=1,readyReplicas=1,replicas=1)
        channel.publish(self.c,self.d)
        self.assertEqual(channel.subprocess.run.call_count,2)
        status.update(observedGeneration=4)
        channel.publish(self.c,self.d)
        self.assertEqual(channel.subprocess.run.call_count,2)

    def test_timeout_requires_atomic_rollback(self):
        channel.subprocess.run.side_effect=None
        channel.subprocess.run.return_value=channel.subprocess.CompletedProcess([],1,stderr=b"timed out")
        with self.assertRaisesRegex(RuntimeError, "Helm failed"):
            channel.publish(self.c,self.d)
        args=channel.subprocess.run.call_args
        self.assertIn("--atomic",args.args[0])
        self.assertGreater(args.kwargs["timeout"],480)
