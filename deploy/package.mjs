import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [sha, output] = process.argv.slice(2);
if (!output || !/^[a-f0-9]{40}$/.test(sha)) throw Error("Expected a full commit SHA and an empty output directory");
const paths = [
  "apps/healing-hub/src", "apps/console/public", "packages/framework/src",
  "packages/contract/src","configs/healing-config.example.json","configs/healing-rules.example.json",
];
const git=(...args)=>execFileSync("git",args,{maxBuffer:4*1024*1024});
const files=git("ls-tree","-rz",sha,"--",...paths).toString().split("\0").filter(Boolean);
if(!files.length || files.some(file=>!/^100(644|755) blob /.test(file) || /\/(?:\.env(?:\.|$)|\.git|\.healing)/.test(file))) throw Error("Unsafe runtime tree");
const bundle=git("archive","--format=tar.gz",sha,"--",...paths);
if(bundle.length>700*1024) throw Error("Review runtime bundle size before promotion");
const checksum=createHash("sha256").update(bundle).digest("hex");
mkdirSync(output,{recursive:true});
writeFileSync(join(output,"runtime.tgz"),bundle,{flag:"wx"});
writeFileSync(join(output,"deploy.yaml"),`apiVersion: apps/v1
kind: Deployment
metadata:
  name: healing-hub
  labels:
    app.kubernetes.io/name: healing-hub
spec:
  replicas: 1
  revisionHistoryLimit: 2
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app.kubernetes.io/name: healing-hub
  template:
    metadata:
      annotations:
        hub.source/revision: "${sha}"
        hub.source/sha256: "${checksum}"
      labels:
        app.kubernetes.io/name: healing-hub
    spec:
      automountServiceAccountToken: false
      enableServiceLinks: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile: {type: RuntimeDefault}
      containers:
        - name: hub
          image: docker.io/library/node@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
          imagePullPolicy: IfNotPresent
          workingDir: /work
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {drop: ["ALL"]}
          command: ["/bin/sh", "-ec"]
          args:
            - |
              echo "${checksum}  /archive/runtime.tgz" | sha256sum -c -
              tar xzf /archive/runtime.tgz -C /work
              exec node apps/healing-hub/src/index.mjs
          env:
            - {name: HOST, value: "127.0.0.1"}
            - {name: PORT, value: "8787"}
            - {name: HEALING_DATA_DIR, value: "/work/state"}
          readinessProbe:
            exec:
              command: ["node","-e","fetch('http://127.0.0.1:8787/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
            initialDelaySeconds: 4
            timeoutSeconds: 5
            periodSeconds: 30
          resources:
            requests: {cpu: 25m, memory: 64Mi, ephemeral-storage: 16Mi}
            limits: {cpu: 250m, memory: 224Mi, ephemeral-storage: 64Mi}
          volumeMounts:
            - {name: archive, mountPath: /archive, readOnly: true}
            - {name: work, mountPath: /work}
      volumes:
        - name: archive
          configMap: {name: hub-source}
        - name: work
          emptyDir: {sizeLimit: 32Mi}
`,{flag:"wx"});
console.log(JSON.stringify({sha,checksum,bytes:bundle.length,files:files.length}));
