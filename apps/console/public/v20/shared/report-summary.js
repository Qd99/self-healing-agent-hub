export function reportSummary(results=[]){
  const counts={pass:0,fail:0,skip:0,error:0,timeout:0,cancelled:0,unknown:0},byId=new Map();
  for(const row of results){const key=Object.hasOwn(counts,row.result)?row.result:"unknown";counts[key]++;const states=byId.get(row.id)||new Set();states.add(key);byId.set(row.id,states);}
  return {counts,total:results.length,flaky:[...byId.values()].filter(v=>v.has("pass")&&["fail","error","timeout"].some(s=>v.has(s))).length,distinct:byId.size};
}
