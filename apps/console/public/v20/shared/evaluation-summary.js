export function evaluationSummary(samples=[]){
  let baselinePass=0,candidatePass=0,regressions=0,improvements=0,unknown=0,paired=0;
  for(const s of samples){if(s.baseline==="pass")baselinePass++;if(s.candidate==="pass")candidatePass++;if(!["pass","fail"].includes(s.baseline)||!["pass","fail"].includes(s.candidate)){unknown++;continue;}paired++;if(s.baseline==="pass"&&s.candidate==="fail")regressions++;if(s.baseline==="fail"&&s.candidate==="pass")improvements++;}
  return {total:samples.length,baselinePass,candidatePass,regressions,improvements,unknown,paired};
}
