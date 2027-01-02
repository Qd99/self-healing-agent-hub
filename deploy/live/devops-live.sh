#!/bin/bash
# Hub-only adapter of the devops build trigger. Reuse requires matching parameters.
set -euo pipefail
test "$1" = build && test "$2" = trigger && test "$3" = healing-hub-release && test "$#" = 6 || exit 2
shift
die() { echo "DEVOPS-ERR: $*" >&2; exit 1; }
info() { echo "$@"; }
load_cred() {
  JENKINS_URL="http://10.43.213.26:8080"
  JENKINS_USER=pipeline-webhook
  JENKINS_API_TOKEN=$(cat /root/defect-pipeline/jenkins-api-token)
  [[ "$JENKINS_API_TOKEN" =~ ^[[:alnum:]]+$ ]] || exit 1
}
jh() { printf 'user = "%s:%s"\n' "$JENKINS_USER" "$JENKINS_API_TOKEN" | curl --config - --noproxy '*' -sS -g -m 18 "$@"; }
jcrumb() {  # 输出 "Field:value"
  jh "$JENKINS_URL/crumbIssuer/api/json" | python3 -c '
import sys,json
d=json.load(sys.stdin)
print(d["crumbRequestField"]+":"+d["crumb"])'
}

ts() { python3 -c "import sys,datetime;print(datetime.datetime.fromtimestamp(int(sys.argv[1])/1000).strftime('%m-%d %H:%M'))" "$1"; }

cmd_build() {
  local sub="${1:-}"; shift || true
  case "$sub" in
    trigger)
      local job="${1:?usage: build trigger <job> [K=V ...]}"; shift || true
      load_cred
      # 幂等：60 分钟内同 job 已有进行中构建，或已有成功构建且无新参数 → 复用
      local inflight
      inflight=$(jh "$JENKINS_URL/job/$job/api/json?tree=inQueue,builds[number,building,timestamp,result,actions[parameters[name,value]]]{0,25}" | python3 -c '
import sys,json,time
expect=dict(x.split("=",1) for x in sys.argv[1:])
r=json.load(sys.stdin)
if r.get("inQueue"):
    print("queued");sys.exit()
for b in r["builds"]:
    actual={p["name"]:p["value"] for a in b.get("actions",[]) for p in a.get("parameters",[])}
    age=(time.time()*1000-b["timestamp"])/60000
    if b.get("building") or (b.get("result")=="SUCCESS" and age<60 and actual==expect):
        print(b["number"]); break' "$@") || die "Jenkins queue state unknown"
      if [[ -n "$inflight" ]]; then
        info "JENKINS#$inflight (reused: 最近已有进行中/成功构建，幂等跳过)"
        return 0
      fi
      local crumb code
      crumb=$(jcrumb) || die "jenkins crumb 获取失败（凭据或网络）"
      local data=(); for kv in "$@"; do data+=(--data-urlencode "$kv"); done
      code=$(jh -o /dev/null -w "%{http_code}" -X POST -H "$crumb" \
        "$JENKINS_URL/job/$job/buildWithParameters" --data-urlencode "token@/opt/healing-hub-release/.job-token" "${data[@]:-}") \
        || die "jenkins 触发请求失败"
      [[ "$code" == 201 || "$code" == 200 ]] || die "jenkins trigger HTTP ${code}（job 不存在或权限）"
      sleep 2
      local n
      n=$(jh "$JENKINS_URL/job/$job/api/json?tree=nextBuildNumber" | python3 -c 'import sys,json;print(json.load(sys.stdin)["nextBuildNumber"]-1)')
      info "JENKINS#$n"
      ;;
    *) exit 2 ;;
  esac
}
cmd_build "$@"
