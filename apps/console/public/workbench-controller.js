/** Request lifecycle for D-G workspaces. Late results cannot cross projects or sessions. */
import { initialWorkbench,isWorkbench,workbenchTabs,recordTabs,workbenchScope,isAdvanced,requirementSections } from "./workbench-model.js";
import { selectedRecord,recordIdentity } from "./workbench-record-views.js";
import { githubWorkspace } from "./v20/api/contract.generated.js";
import { boundActivity, decisionBinding, decisionOf } from "./requirement-lifecycle-model.js";
import { poolGroups, poolViews } from "./requirement-pool.js";
import { batchCandidates, batchRequest, checkBatchReceipt } from "./requirement-batch.js";
import { checkFindings, repairBlock, repairReceipt } from "./monitoring-findings.js";

function checkMonitoringResult(tab, query, data) {
  const invalid = () => { throw new Error("监控响应与当前查询不符或格式错误。"); };
  if (query.namespace && data.namespace !== query.namespace) invalid();
  if (tab === "metrics") {
    const templates = data.templates ?? [];
    if (!Array.isArray(templates) || templates.length > 24 || templates.some(q => !q ||
        typeof q.id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(q.id) || typeof q.label !== "string" ||
        !["cores","bytes","count","ms","perSecond","seconds","ratio"].includes(q.unit))) invalid();
    const defaults = { cpu: "cores", memory: "bytes", restarts: "count" };
    const unit = Object.hasOwn(defaults, query.metric) ? defaults[query.metric] :
      templates.find(q => q.id === query.metric)?.unit;
    if (!unit) invalid();
    if (data.metric !== query.metric || data.range !== query.range || data.unit !== unit ||
        !Number.isFinite(data.start) || !Number.isFinite(data.end) || data.start >= data.end ||
        !Array.isArray(data.points) || data.points.length > 241) invalid();
    let previous = -Infinity;
    for (const point of data.points) {
      if (!Array.isArray(point) || point.length !== 2) invalid();
      const [at, value] = point;
      if (!Number.isFinite(at) || at < data.start || at > data.end || at <= previous ||
          (value !== null && !Number.isFinite(value))) invalid();
      previous = at;
    }
    return;
  }
  if (tab === "panels") {
    const uid = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,40}$/.test(value);
    if (data.dashboard?.uid !== query.dashboard || !uid(query.dashboard) ||
        !Array.isArray(data.dashboards) || !data.dashboards.every(uid) || !data.dashboards.includes(query.dashboard) ||
        !Array.isArray(data.panels) || data.panels.some(p => !Number.isSafeInteger(p?.id) || p.id <= 0 ||
          typeof p.title !== "string" || typeof p.canEmbed !== "boolean") ||
        !Array.isArray(data.datasources) || data.datasources.some(d => !uid(d?.uid) || !["prometheus","alertmanager","loki"].includes(d.type))) invalid();
    return;
  }
  if (!Array.isArray(data.items) || data.items.some(row => !row || typeof row !== "object")) invalid();
  if (tab === "alerts" || tab === "alert-rules") {
    if (data.items.some(row => row.namespace !== query.namespace)) invalid();
  } else if (data.page !== query.page || data.items.some(row => !Number.isFinite(Date.parse(row.at)))) {
    invalid();
  }
}

export function createWorkbenchController({state,api,render,runMutation,requireAuthentication,refreshSnapshot,go,restoreFilters,now=Date.now}){
  let generation=0,request;
  const projectKey=()=>workbenchScope(state);
  const usable=()=>state.mode==="live"&&Boolean(state.snapshot)&&!state.authRequired;
  function reset(){
    generation++;
    request?.abort();
    request=undefined;
    state.workbench=null;
  }
  const readView = () => state.view === "approvals" && state.approvalScope === "requirements" ? "requirements" : state.view;
  function ensure(){
    const view = readView();
    if(!isWorkbench(view)){if(state.workbench)reset();return null;}
    const scope = projectKey();
    if(state.workbench?.view!==view||state.workbench?.scope!==scope){
      reset();
      state.workbench={...initialWorkbench(view),
        ...(state.consoleRoute?.view === state.view ? state.consoleRoute.workbench : {}), scope};
      Object.assign(state.workbench, restoreFilters?.(state.workbench));
    }
    return state.workbench;
  }
  const isCurrent=(w,g)=>state.workbench===w&&generation===g&&w.scope===projectKey()&&readView()===w.view&&usable();
  const freshReview=()=>({role:"product",verdict:"changes-required",note:""});
  function assertGithubSource(data) {
    if (data.sync && data.sync.sourceInstanceId !== `github:${state.snapshot.project.repo}`)
      throw Object.assign(new Error("GitHub 来源与当前项目不一致，请刷新后核对。"), { code: "GITHUB_SOURCE_CHANGED" });
  }
  function clearSelection(w){
    w.relatedPull = null;
    w.decisionDraft = null;
    w.embedPanelId = null;
    w.panelId = null;
    w.closedFindingGroups = null;
    w.openFindingHistory = null;
    w.findingDraft = null;
    w.findingFeedback = null;
    w.selected=null;w.detail=null;w.reviews=null;w.commentPage=1;w.detailPage=1;w.detailFilter="all";
    w.discussionOpen=false;w.commentQuery="";w.requirementSection="document";
    w.issueDraft=null;w.issueEditing=false;w.editorBody="";w.editorMode="source";w.editorSaved=false;w.editorBaseHash="";w.editorBaseUpdatedAt="";
    w.issueEditEnabled=false;w.issuePublishConfirm=false;w.issuePublishIntent=null;w.editorDraftVersion=0;w.issuePublishToken="";w.issuePublishRequestId=null;w.issuePublishReceipt=null;
    w.reviewDraft=freshReview();
  }
  function flagGithubReadError(w, error, part) {
    w.githubReadError = { code: error.code || "REQUEST_FAILED", part };
    if (["GITHUB_SOURCE_CHANGED", "WORKBENCH_UNCONFIGURED"].includes(error.code) ||
        (part === "list" && [403, 404].includes(error.status))) {
      w.data = null;
      clearSelection(w);
    } else if ([403, 404].includes(error.status)) {
      const selected = w.selected;
      clearSelection(w);
      w.selected = selected; // The freshly read list is still usable.
    }
  }
  const differentHead = (a, b) => a && b && a.toLowerCase() !== b.toLowerCase();
  async function sync(force=false, { reuseGithubList = false } = {}){
    const w=ensure();
    if(!w||!usable())return;
    if (state.pendingAction && !(state.pendingAction === "finding-repair" && w.view === "metrics" && !w.findingDraft)) return;
    if (w.batchDraft || (!force && w.decisionDraft)) return;
    if (!force && w.findingDraft && currentRepairDraft(w)) return;
    if (!force && w.view === "requirements" && w.githubPaused) return;
    const taskTrace = w.view === "trace" && w.tab === "trace";
    const selected = taskTrace && state.snapshot.tasks.find(({ task }) => task.id === state.traceSelected);
    const historyTask = selected && !selected.observation?.events?.length ? selected.task.id : "";
    const historyChanged = taskTrace && w.traceTaskId !== historyTask;
    if (historyChanged) {
      generation++;
      request?.abort();
      request = undefined;
      Object.assign(w, { traceTaskId: historyTask, data: null, loading: false, error: "", loadedAt: 0 });
    }
    if (taskTrace && !historyTask) return;
    const active=typeof document!=="undefined"?document.activeElement:null;
    if(!force&&!historyChanged&&(w.loading||w.draft||w.reviewDraft.note||Object.keys(w.advancedDraft||{}).length||w.advancedUntil!==null||active?.matches?.("input,textarea,select,[contenteditable='true']")||now()-w.loadedAt<30000))return;
    const g=++generation;
    request?.abort();
    const controller=new AbortController();
    request=controller;
    const read=(kind,params)=>api.readWorkbench(kind,params,{signal:controller.signal});
    if (w.view === "metrics") w.advancedProfiles = null;
    if (w.tab === "findings") {
      w.findingDraft = null;
      if (force) w.openFindingHistory = null;
    }
    // A new issue observation cannot attest the previously read PR HEAD.
    if (w.view === "requirements") w.relatedPull = null;
    w.loading=true;w.error="";render();
    let readingGithub = null;
    try{
      if (taskTrace) {
        const data = await api.readAdvanced("trace", { workflow: historyTask }, { signal: controller.signal });
        if (isCurrent(w,g)) w.data = data;
      } else if(isAdvanced(w.tab)){
        const config=await api.readAdvanced("profiles",{},{signal:controller.signal});if(!isCurrent(w,g))return;
        if ((w.view === "metrics" || w.view === "ai-metrics") && typeof config.enabled !== "boolean") throw new Error("无法确认高级监控是否启用。");
        w.advancedProfiles=config;
        if(!config.enabled){w.data=null;w.advancedDetail=null;return;}
        const kind=["advanced-jobs","advanced-evaluations","advanced-radar"].includes(w.tab)?"jobs":w.tab.slice(9);
        const params=kind==="trace"?{workflow:w.advancedWorkflow,after:w.advancedAfter,until:w.advancedUntil}:{page:w.page};
        const data=await api.readAdvanced(kind,params,{signal:controller.signal});if(!isCurrent(w,g))return;
        if (w.view === "metrics") checkMonitoringResult(w.tab, params, data);
        if (w.view === "ai-metrics" && !Array.isArray(data?.items))
          throw new Error("未取得评测作业列表。");
        w.data=data;
        if (kind === "jobs" && w.advancedDetail?.id) {
          const id = w.advancedDetail.id;
          if (w.view === "ai-metrics" && !data.items.some(job => job.id === id && job.kind === "evaluation")) {
            w.advancedDetail = null;
          } else {
            const detail = await api.readAdvanced("job", { id }, { signal: controller.signal });
            if (!isCurrent(w,g)) return;
            if (detail.id !== id || (w.view === "ai-metrics" && detail.kind !== "evaluation"))
              throw new Error("读取的作业与选择不符。");
            w.advancedDetail = detail;
          }
        }
      }else if(w.view==="requirements"){
        readingGithub = "list";
        const reuse = reuseGithubList && w.pendingIssueRead !== "list" && w.githubReadError?.part !== "list" &&
          w.data?.items.some((item) => String(item.number) === String(w.selected));
        const inbox = state.view === "approvals";
        const pool = !inbox && w.tab === "github-issues";
        // Pausing clears loading, but an interrupted read cannot certify the previous page.
        if (pool) w.pendingIssueRead = reuse ? "detail" : "list";
        const data = reuse ? w.data : inbox ? await read("requirement-inbox",{page:w.page}) : await read(w.tab, { page: w.page, state: w.githubState });
        if(!isCurrent(w,g))return;
        if (inbox && (data.source !== "local-inbox" || data.actor !== state.snapshot.auth?.actor ||
            data.projectId !== state.snapshot.project.id || data.repo !== state.snapshot.project.repo || !Array.isArray(data.items)))
          throw Error("待办来源或管理身份不一致，请刷新。");
        if (!inbox) assertGithubSource(data);
        w.data=data;
        if (pool && !reuse) w.staleIssueTitles = null;
        const selected=(data.items||[]).find(x=>String(x.number)===String(w.selected))||(data.items||[])[0];
        if (pool) w.pendingIssueRead = selected ? "detail" : null;
        if(!selected){clearSelection(w);w.githubReadError=null;return;}
        if(String(selected.number)!==String(w.selected)){clearSelection(w);w.selected=String(selected.number);}
        const old=w.detail?.item;
        const pr = w.tab === "github-prs";
        // A newer HEAD invalidates the previous projection even if the
        // detail read fails. Conflicting observations are never shown as current.
        if (pr && differentHead(old?.headSha, selected.headSha)) w.detail = null;
        readingGithub = "detail";
        if (!reuse) render(); // A slow detail must not block the new list.
        const detail=await read(pr?"github-pr":"github-issue",{number:selected.number,page:w.commentPage});
        if(!isCurrent(w,g))return;
        assertGithubSource(detail);
        if (detail.item.number !== selected.number)
          throw Object.assign(new Error("GitHub 返回的详情不属于所选条目。"), { code: "INVALID_RESPONSE" });
        if (pr && differentHead(detail.item.headSha, selected.headSha)) {
          w.detail = null;
          // Never stamp a new detail with an older list observation. Retry once
          // with a fresh list; a conflicting fresh pair still fails closed.
          if (reuse) return sync(true);
          throw Object.assign(new Error("列表与详情的 PR 提交不一致，请刷新后核对。"), { code: "GITHUB_HEAD_CHANGED" });
        }
        w.githubReadError = null;
        if (pool) {
          w.pendingIssueRead = null;
          if (selected.title !== detail.item.title) (w.staleIssueTitles ??= new Set()).add(selected.number);
        }
        readingGithub = null;
        if(old&&(old.contractHash!==detail.item.contractHash||old.baselineSha!==detail.item.baselineSha)){
          // Never apply an opinion drafted for the previous contract to a new one.
          if(w.reviewDraft.note)w.error="需求版本已变化，原意见未自动提交，请重新阅读。";
          w.reviewDraft=freshReview();
          w.decisionDraft=null;w.relatedPull=null;
          w.reviews=null;
        }
        if (inbox) {
          const record = decisionOf(detail.item,state.snapshot.project);
          if (!record || record.actor !== state.snapshot.auth?.actor || !["submit","resubmit"].includes(record.payload.decision)) {
            w.data={...data,items:data.items.filter(row=>row.number!==selected.number)};
            clearSelection(w);
            return;
          }
        }
        w.detail=detail;
        if(w.tab==="github-issues"){
          const saved = api.readIssueDraft ? await api.readIssueDraft({number:detail.item.number},{signal:controller.signal}) : {draft:null};
          if(!isCurrent(w,g))return;
          if(!w.issueEditing)w.issueDraft=saved.draft;
          if(saved.pending)w.issuePublishReceipt=saved.pending;
          if(w.issuePublishConfirm){w.issuePublishConfirm=false;w.issuePublishToken="";}
          const editStatus=api.readIssueEditStatus ? await api.readIssueEditStatus({signal:controller.signal}) : {enabled:false};
          if(!isCurrent(w,g))return;
          w.issueEditEnabled=editStatus.enabled===true;
          if(w.issueDraft && (w.issueDraft.baseHash !== detail.item.contractHash || w.issueDraft.baseUpdatedAt !== detail.item.updatedAt))
            w.editorSaved=false;
          const reviews=await read("records",{kind:"review",issueNumber:detail.item.number,contractHash:detail.item.contractHash,baselineSha:detail.item.baselineSha,pageSize:20});
          if(!isCurrent(w,g))return;
          w.reviews=reviews;
        }
      }else if (w.view === "metrics") {
        const namespace = w.namespace || state.snapshot.monitoring?.namespaces?.[0];
        if (!namespace) throw new Error("未配置监控命名空间。");
        if (w.tab === "findings") {
          const page = w.page;
          const data = await api.readMonitoringFindings({ namespace, page }, { signal: controller.signal });
          if (!isCurrent(w,g)) return;
          checkFindings(data, state.snapshot.project.id, namespace, page);
          w.data = data;
          return;
        }
        const params = { namespace };
        if (w.tab === "metrics") Object.assign(params, { metric: w.metric, range: w.range });
        if (w.tab === "panels") params.dashboard = w.dashboardUid || state.snapshot.monitoring.grafana.dashboardUid;
        const data = await read(w.tab, params);
        if (!isCurrent(w,g)) return;
        checkMonitoringResult(w.tab, params, data);
        if (w.tab === "panels" && !data.panels.some(p => p.id === w.embedPanelId && p.canEmbed))
          w.embedPanelId = null;
        if (w.tab === "metrics") w.metricTemplates = data.templates || [];
        if (w.tab === "metrics" && w.sampleIndex !== null) {
          const at = w.data?.points?.[w.sampleIndex]?.[0];
          const index = data.points.findIndex(point => point[0] === at);
          w.sampleIndex = index < 0 ? null : index;
        }
        w.data = data;
      }else{
        const kind=recordTabs.has(w.tab)?"records":w.tab;
        const params=kind==="records"?{kind:w.tab,page:w.page,pageSize:20,...(w.historyKey?{key:w.historyKey,history:1}:{})}:{page:w.page};
        const data=await read(kind,params);
        if(!isCurrent(w,g))return;
        if (w.view === "ai-evaluations" && (!Array.isArray(data?.items) ||
            data.items.some(row => row?.kind !== "evaluation" || !Array.isArray(row.payload?.samples) ||
              row.payload.samples.some(sample => !sample || typeof sample !== "object"))))
          throw new Error("评测记录响应格式不符。");
        w.data=data;
        if(recordTabs.has(w.tab)){
          const selected=(data.items||[]).find(x=>recordIdentity(x)===w.selected)||(data.items||[])[0];
          w.selected=selected?recordIdentity(selected):null;
        }
      }
    }catch(error){
      if(!isCurrent(w,g)||error.name==="AbortError")return;
      if (taskTrace && error.code === "ADVANCED_DISABLED") {
        w.data = null;
        return;
      }
      if (w.view === "ai-metrics" || w.view === "ai-evaluations") {
        w.data = null;
        w.advancedDetail = null;
        clearSelection(w);
      }
      if (readingGithub) flagGithubReadError(w, error, readingGithub);
      w.error=error.message||"读取未完成。";
      if (w.view === "metrics") {
        w.embedPanelId = null;
        w.data = null;
        w.sampleIndex = null;
        if (error.code === "ADVANCED_DISABLED") {
          w.advancedProfiles = { enabled: false };
          w.error = "";
        } else if (error.status === 403) {
          w.error = "没有读取权限。" + w.error;
        }
      }
      if(error.status===401){requireAuthentication(error);render();return;}
    }finally{
      if(isCurrent(w,g)){w.loading=false;w.loadedAt=now();render();}
    }
  }
  function reload(w){
    w.page=1;w.detailPage=1;w.detailFilter="all";w.sampleIndex=null;w.data=null;w.githubReadError=null;clearSelection(w);
    if(w.view==="trace"&&!isAdvanced(w.tab))render();else void sync(true);
  }
  function selectTask(id){
    const w=ensure();
    if(w?.view==="trace"){
      w.selected=id;w.query="";
      const tasks=state.snapshot?.tasks||[],index=tasks.findIndex(t=>t.task.id===id);
      w.page=index>=0?Math.floor(index/12)+1:1;render();
    }
  }
  const dirty=w=>Boolean(w.batchDraft||w.decisionDraft||w.draft||w.reviewDraft.note||w.issueEditing&&w.editorBody!==(w.issueDraft?.body??w.detail?.item?.body));
  function notifyUnsaved(w) {
    const draft = w.decisionDraft || w.batchDraft;
    if (draft) draft.notice = "请先保存或取消当前录入。";
    else w.error = "请先保存或取消当前录入。";
    render();
  }
  // A presentation change repaints the page. The two task forms keep their drafts in the DOM.
  function renderPoolChange(w) {
    const inputs = globalThis.document?.querySelectorAll?.(".req-pool .ws97-convert [name]") || [];
    render();
    if (state.workbench !== w || w.scope !== projectKey()) return;
    for (const field of inputs) {
      const form = document.getElementById(field.form.id);
      if (form && form.dataset.number === field.form.dataset.number)
        form.elements.namedItem(field.name).value = field.value;
    }
  }
  async function readRelatedPull(w, item, number) {
    if (!Number.isSafeInteger(number) || number < 1) return;
    const result = {issue:item.number,number,loading:true};
    const same = () => state.workbench === w && readView() === w.view && w.scope === projectKey() &&
      w.relatedPull === result && w.detail?.item.number === item.number && usable() &&
      boundActivity(w.detail.item,state.snapshot.project)?.threads.some(t=>t.prNumber === number);
    w.relatedPull = result; render();
    try {
      const data = await api.readWorkbench("github-pr",{number,page:1});
      if (!same()) return;
      if (data.source !== "github" || data.sync?.sourceInstanceId !== "github:" + state.snapshot.project.repo ||
          data.item?.number !== number || data.item.kind !== "pr") throw Error("PR 来源与当前项目不一致。");
      result.item = data.item;
      result.observedAt = data.sync.observedAt;
    } catch (error) {
      if (!same()) return;
      if (error.status === 401) { requireAuthentication(error); render(); return; }
      result.error = error.message || "PR 读取失败";
    } finally { if (same()) { result.loading=false; render(); } }
  }
  function handleClick(event,button){
    const action=button?.dataset?.action;
    if(action==="adv-open-workflow"&&state.view==="trace"){const w=ensure();w.tab="advanced-trace";w.advancedWorkflow=button.dataset.id;w.advancedAfter=0;w.advancedUntil=null;w.data=null;void sync(true);return true;}
    if(action?.startsWith("adv-")){const w=ensure();if(w&&isAdvanced(w.tab)&&!button.disabled){event.preventDefault?.();advancedClick(w,action,button);}return true;}
    if(!action?.startsWith("wb-")||action==="wb-open-trace")return false;
    const previous = state.workbench;
    const w=ensure();if(!w||button.disabled)return true;
    event.preventDefault?.();
    if (action === "wb-req-view" || action === "wb-req-filter") {
      if (w !== previous || state.view !== "requirements" || w.tab !== "github-issues") return true;
      const key = button.dataset.value;
      if (action === "wb-req-view" && Object.hasOwn(poolViews, key)) w.reqView = key;
      if (action === "wb-req-filter" && (key === "all" || Object.hasOwn(poolGroups, key))) {
        w.reqFilter = key;
        w.reqClosed?.delete(key);
      }
      renderPoolChange(w);
    } else if (action === "wb-batch-open") {
      const rows = batchCandidates(state, w);
      if (rows.length && !dirty(w)) w.batchDraft = { rows, selected: [], note: "" };
      render();
    } else if (action === "wb-batch-cancel") {
      if (!state.pendingAction) { w.batchDraft = null; void sync(true); }
    } else if (action === "wb-mobile-back") {
      w.mobileDetail=false; render();
      if (typeof document !== "undefined") {
        const target = w.fromPool && document.getElementById("req-open-" + w.selected);
        (target || document.getElementById("rw-result-" + w.selected))?.focus();
      }
    } else if (action === "wb-mobile-action") {
      w.requirementSection="document";render();document.querySelector(".rw-decision")?.focus();
    } else if (action === "wb-permission-refresh") {
      void refreshSnapshot();
    } else if (action === "wb-decision-open") {
      const binding = decisionBinding(state,w);
      if (binding && ["return","reject","submit","resubmit"].includes(button.dataset.value)) {
        w.requirementSection = "document";
        w.decisionDraft = { key:JSON.stringify(binding), action:button.dataset.value, note:"" };
        render();
        if (typeof document !== "undefined") document.getElementById("wb-decision-note")?.focus();
      }
    } else if (action === "wb-decision-cancel") {
      w.decisionDraft = null; render();
    } else if (action === "wb-thread-log" || action === "wb-related-pr") {
      const item = w.detail?.item, thread = boundActivity(item,state.snapshot?.project)?.threads.find(t =>
        action === "wb-thread-log" ? t.id === button.dataset.id : t.prNumber === Number(button.dataset.id));
      if (usable() && !state.stale && !w.loading && !w.error && !w.githubReadError && Number(w.selected) === item?.number && thread) {
        if (action === "wb-thread-log" && state.collab) {
          state.collab.selectedRoom = thread.id;
          go("rooms");
        } else if (action === "wb-related-pr") void readRelatedPull(w,item,thread.prNumber);
      }
    } else if(action==="wb-refresh"){
      if(w.view==="trace"&&!isAdvanced(w.tab))void refreshSnapshot();else if(!dirty(w))void sync(true);
    }else if(action==="wb-panel-embed" && w.tab==="panels"){
      const id = Number(button.dataset.id);
      if (usable() && w.data?.panels.some(p => p.id === id && p.canEmbed))
        w.embedPanelId = w.embedPanelId === id ? null : id;
      render();
    }else if(action==="wb-finding-repair" && w.tab==="findings"){
      const row = w.data?.items.find(item => item.id === button.dataset.id);
      if (repairBlock(state, w, row)) return true;
      const {sourceId, sourceFingerprint} = state.snapshot.integrations.jenkins;
      w.findingDraft = {id:row.id, sourceId, sourceFingerprint, buildNumber:"", error:""};
      w.findingFeedback = null;
      render();
      if (typeof document !== "undefined") document.getElementById("wb-finding-build")?.focus();
    }else if(action==="wb-finding-cancel" && w.tab==="findings" && !state.pendingAction){
      w.findingDraft = null;
      render();
    }else if(action==="wb-retry-github-detail"&&w.view==="requirements"){
      if(!w.loading&&!dirty(w)&&w.githubReadError?.part==="detail")
        void sync(true,{reuseGithubList:true});
    }else if(action==="wb-github-sync"&&w.view==="requirements"){
      w.githubSyncOpen = !w.githubSyncOpen;
      render();
    }else if(action==="wb-github-pause"&&w.view==="requirements"){
      w.githubPaused = !w.githubPaused;
      if (w.githubPaused) {
        // Stop a request already in progress as well as future automatic reads.
        generation++;
        request?.abort();
        request=undefined;
        w.loading=false;
      }
      render();
      if (!w.githubPaused && !dirty(w)) void sync(true);
    }else if(action==="wb-discussion-toggle"&&w.view==="requirements"){
      w.discussionOpen = Boolean(w.detail) && !w.discussionOpen;
      render();
      if (!w.discussionOpen && button.id === "wb-discussion-close" && typeof document !== "undefined")
        document.getElementById("wb-discussion-toggle")?.focus({ preventScroll: true });
    }else if(action==="wb-requirement-section"&&w.view==="requirements"){
      const value = button.dataset.value;
      if (!requirementSections(w.tab).some(([id]) => id === value)) return true;
      w.requirementSection = value;
      if (w.tab === "github-prs" && value === "reviews") w.discussionOpen = Boolean(w.detail);
      render();
    }else if(action==="wb-comment-clear"&&w.view==="requirements"){
      w.commentQuery="";
      render();
    }else if(action==="wb-editor-open"&&w.view==="requirements"&&w.tab==="github-issues"){
      const issue=w.detail?.item;
      if(!issue||issue.bodyTruncated||issue.bodyRedacted)return true;
      w.issueEditing=true;w.editorBody=w.issueDraft?.body??issue.body;w.editorMode="source";w.editorSaved=false;
      w.editorBaseHash=w.issueDraft?.baseHash??issue.contractHash;w.editorBaseUpdatedAt=w.issueDraft?.baseUpdatedAt??issue.updatedAt;
      w.editorDraftVersion=w.issueDraft?.version??0;
      if(w.issuePublishReceipt?.state==="unknown")w.issuePublishConfirm=true;
      render();
    }else if(action==="wb-editor-preview"&&w.issueEditing){
      w.editorMode=w.editorMode==="preview"?"source":"preview";render();
    }else if(action==="wb-editor-refresh"&&w.issueEditing){
      void sync(true); // Keep unsaved input while rereading the actual GitHub Issue.
    }else if(action==="wb-editor-rebase"&&w.issueEditing&&w.detail?.item){
      const issue=w.detail.item;
      if(issue.bodyTruncated||issue.bodyRedacted)return true;
      w.editorBaseHash=issue.contractHash;w.editorBaseUpdatedAt=issue.updatedAt;
      w.editorSaved=false;w.issuePublishConfirm=false;w.issuePublishRequestId=null;render();
    }else if(action==="wb-editor-confirm"&&w.issueEditing){
      const item=w.detail?.item;
      if(w.issueEditEnabled&&!w.loading&&w.issuePublishReceipt?.state!=="unknown"&&item&&!item.bodyTruncated&&!item.bodyRedacted&&w.issueDraft&&w.issueDraft.body===w.editorBody&&
        w.editorBaseHash===item.contractHash&&w.editorBaseUpdatedAt===item.updatedAt&&
        w.issueDraft.baseHash===item.contractHash&&w.issueDraft.baseUpdatedAt===item.updatedAt&&w.issueDraft.body!==item.body){
        w.issuePublishConfirm=true;w.issuePublishRequestId ||= crypto.randomUUID();
        w.issuePublishIntent={number:item.number,draftVersion:w.issueDraft.version,requestId:w.issuePublishRequestId,body:w.issueDraft.body,original:item.body,baseUpdatedAt:item.updatedAt};
        render();
      }
    }else if(action==="wb-editor-confirm-cancel"){
      w.issuePublishConfirm=false;w.issuePublishToken="";render();
    }else if(action==="wb-issue-reconcile"&&w.issuePublishReceipt?.state==="unknown"&&w.issuePublishToken){
      const token=w.issuePublishToken;w.issuePublishToken="";
      const issue=w.detail?.item.number,selection=w.selected;
      void api.reconcileIssueDraft(w.issuePublishReceipt.requestId,token).then(result=>{
        if(state.workbench!==w||w.selected!==selection||w.detail?.item.number!==issue)return;
        w.issuePublishReceipt=result;
        if(result.state==="verified"){w.issueEditing=false;w.issuePublishConfirm=false;void sync(true);}
        render();
      }).catch(error=>{if(state.workbench===w){w.error=error.message;render();}});
    }else if(action==="wb-editor-cancel"&&w.issueEditing){
      w.issueEditing=false;w.editorBody="";w.issuePublishToken="";w.issuePublishConfirm=false;render();
    }else if(action==="wb-tab"){
      const tab=button.dataset.tab;
      if(!workbenchTabs[w.view].some(([id])=>id===tab)||w.tab===tab)return true;
      if(dirty(w)){notifyUnsaved(w);return true;}
      w.tab=tab;w.query="";w.status="all";w.historyKey="";w.advancedDraft={};w.advancedDetail=null;w.advancedUntil=null;w.advancedAfter=0;w.advancedCasePage=1;w.advancedRadarIndex=null;reload(w);
    }else if(action==="wb-page"){
      if(dirty(w))return true;
      const maxPage = w.view === "requirements" ? githubWorkspace.maxPage : 100000;
      w.page=Math.min(maxPage,Math.max(1,Number(button.dataset.page)||1));clearSelection(w);
      if (w.view === "ai-metrics") w.advancedDetail = null;
      if((w.view==="trace"&&!isAdvanced(w.tab))||w.tab==="alerts")render();else{w.data=null;void sync(true);}
    }else if(action==="wb-comment-page"){
      if(dirty(w))return true;
      w.commentPage=Math.min(githubWorkspace.maxPage,Math.max(1,Number(button.dataset.page)||1));void sync(true, { reuseGithubList: true });
    }else if(action==="wb-select"){
      if(dirty(w)){notifyUnsaved(w);return true;}
      clearSelection(w);w.selected=button.dataset.id;w.mobileDetail=true;
      if(w.view==="requirements"){
        w.fromPool = state.view === "requirements" && button.id === "req-open-" + w.selected;
        void sync(true, { reuseGithubList: true });
        if (typeof document !== "undefined" && globalThis.matchMedia?.("(max-width: 700px)").matches)
          document.getElementById("wb-mobile-back")?.focus();
        else if (w.fromPool && typeof document !== "undefined")
          document.querySelector(".rw-surface")?.scrollIntoView({ block: "start" });
      }else render();
    }else if(action==="wb-detail-filter"){
      w.detailFilter=button.dataset.value;w.detailPage=1;render();
    }else if(action==="wb-detail-page"){
      w.detailPage=Math.max(1,Number(button.dataset.page)||1);render();
    }else if(action==="wb-cancel"){
      w.draft=null;w.decisionDraft=null;w.reviewDraft=freshReview();w.error="";render();
    }else if(action==="wb-new"&&recordTabs.has(w.tab)&&usable()){
      if(!dirty(w))w.draft={key:"",expectedVersion:0,text:""};
      w.error="";render();
    }else if(action==="wb-edit"&&recordTabs.has(w.tab)&&usable()&&!w.historyKey){
      const record=selectedRecord(w);
      if(record&&record.kind!=="test-run"&&!dirty(w))w.draft={key:record.key,expectedVersion:record.version,text:JSON.stringify(record.payload,null,2)};
      render();
    }else if(action==="wb-history"&&recordTabs.has(w.tab)){
      if(dirty(w))return true;w.historyKey=button.dataset.id;reload(w);
    }else if(action==="wb-history-close"&&recordTabs.has(w.tab)){
      if(dirty(w))return true;w.historyKey="";reload(w);
    }else if(action==="wb-map-case"&&w.tab==="zentao"&&usable()){
      const item=w.data?.items?.find(x=>String(x.id)===String(button.dataset.id));
      if(item&&item.version){
        const payload={productId:w.data.product,caseId:item.id,caseVersion:item.version,automatedId:"",requirementRef:item.story?"ZenTao story "+item.story:"",note:""};
        w.tab="case-map";w.query="";w.page=1;w.data=null;w.selected=null;
        w.draft={key:"",expectedVersion:0,text:JSON.stringify(payload,null,2)};render();void sync(true);
      }
    }
    return true;
  }
  function handleToggle({ target }) {
    const hash = target.dataset?.findingGroup;
    const w = state.workbench;
    const group = target.dataset?.reqGroup;
    if (group && target.isConnected && state.view === "requirements" &&
        w?.tab === "github-issues" && w.scope === projectKey() && Object.hasOwn(poolGroups, group)) {
      if (target.open) w.reqClosed?.delete(group);
      else (w.reqClosed ??= new Set()).add(group);
      return;
    }
    if (!target.isConnected || w?.tab !== "findings" || w.scope !== projectKey()) return;
    const id = target.dataset?.findingHistory;
    if (id && w.data?.items.some(row => row.id === id)) {
      if (target.open) (w.openFindingHistory ??= new Set()).add(id);
      else w.openFindingHistory?.delete(id);
    }
    if (!hash) return;
    if (target.open) w.closedFindingGroups?.delete(hash);
    else (w.closedFindingGroups ??= new Set()).add(hash);
  }
  function handleInput(event){
    const previous = state.workbench;
    const w=ensure();if(!w)return false;
    const id=event.target?.id,value=event.target?.value;
    if (id === "wb-req-search" && state.view === "requirements" && w.tab === "github-issues") {
      if (w !== previous) return true;
      w.query = String(value || "").slice(0, 300);
      if (!event.isComposing) renderPoolChange(w);
      return true;
    }
    if (id === "wb-batch-note" && w.batchDraft && !w.batchDraft.body) { w.batchDraft.note=String(value || "").slice(0,500); return true; }
    if (id === "wb-decision-note" && w.decisionDraft) { w.decisionDraft.note=String(value || "").slice(0,500); return true; }
    if (id === "wb-finding-build" && w.findingDraft) {
      w.findingDraft.buildNumber = value;
      const confirm = event.target.form?.elements.confirm;
      if (confirm) confirm.checked = false;
      return true;
    }
    if(isAdvanced(w.tab)&&event.target?.closest?.("form[id^=adv-]")&&event.target.name&&event.target.name!=="confirm"){w.advancedDraft[event.target.name]=String(value??"");return true;}
    if(id==="adv-case-query"&&isAdvanced(w.tab)){w.advancedCaseQuery=String(value||"").slice(0,300);w.advancedCasePage=1;if(!event.isComposing)render();return true;}
    if(id==="wb-search"){w.query=String(value||"").slice(0,300);w.detailPage=1;if(w.view==="trace"||w.tab==="alerts")w.page=1;if(!event.isComposing)render();return true;}
    if(id==="wb-comment-search"&&w.view==="requirements"){w.commentQuery=String(value||"").slice(0,300);if(!event.isComposing)render();return true;}
    if(id==="wb-editor-body"&&w.issueEditing){w.editorBody=String(value??"").slice(0,24001);w.editorSaved=false;w.issuePublishConfirm=false;w.issuePublishRequestId=null;return true;}
    if(id==="wb-editor-token"&&w.issuePublishConfirm){w.issuePublishToken=String(value??"").slice(0,256);return true;}
    if(id==="wb-review-note"){w.reviewDraft.note=String(value||"").slice(0,4000);return true;}
    if(w.draft&&id==="wb-key"){w.draft.key=String(value||"").slice(0,120);return true;}
    if(w.draft&&id==="wb-payload"){w.draft.text=String(value||"");return true;}
    return false;
  }
  function handleChange(event){
    const w=ensure();if(!w)return false;
    const id=event.target?.id,value=event.target?.value;
    if (w.batchDraft && !w.batchDraft.body && event.target?.name === "issueNumber" && event.target.form?.id === "wb-batch-form") {
      const n = Number(value);
      w.batchDraft.selected = w.batchDraft.selected.filter(number => number !== n);
      if (event.target.checked) w.batchDraft.selected.push(n);
      return true;
    }
    if (w.view === "ai-metrics" && id === "worker-usage-range" && ["all", "1", "7"].includes(value)) {
      w.workerDays = value;
      render();
      return true;
    }
    if(isAdvanced(w.tab)&&id?.startsWith("adv-")){
      if(id==="adv-profile"){w.advancedDraft.profile=value;w.advancedRequestId=null;render();}
      else if(id==="adv-task"){w.advancedDraft.taskId=value;w.advancedRequestId=null;}
      else if(id==="adv-effect-kind"){w.advancedDraft.effectKind=value;render();}
      else if(id==="adv-replay"){w.advancedUntil=Number(value);w.advancedAfter=0;void sync(true);}
      else if(id==="adv-metric"){w.advancedMetric=value;render();}
      else if(id==="adv-case-result"){w.advancedResult=value;w.advancedCasePage=1;render();}
      else if(id==="adv-effect-outcome"){w.advancedDraft.effectOutcome=value;}
      return true;
    }
    if(id==="wb-github-state"){if(dirty(w)){render();return true;}w.githubState=value;reload(w);return true;}
    if(id==="wb-namespace"){
      if (w.tab === "findings" && !state.snapshot?.monitoring?.namespaces?.includes(value)) return true;
      if (w.metricTemplates?.some(q => q.id === w.metric)) w.metric = "cpu";
      w.metricTemplates=[];w.dashboardUid=null;w.namespace=value;reload(w);return true;
    }
    if(id==="wb-dashboard" && w.tab==="panels") {
      if (!w.data?.dashboards.includes(value)) return true;
      w.dashboardUid=value;reload(w);return true;
    }
    if(id==="wb-panel" && w.tab==="panels") {
      if (!w.data?.panels.some(p => p.id === Number(value))) return true;
      w.panelId=Number(value);w.embedPanelId=null;render();return true;
    }
    if(id==="wb-metric"){w.metric=value;reload(w);return true;}
    if(id==="wb-range"){w.range=value;reload(w);return true;}
    if(id==="wb-alert-status"){w.status=value;w.page=1;render();return true;}
    if(id==="wb-sample"){w.sampleIndex=Number(value);render();return true;}
    if(id==="wb-role"){w.reviewDraft.role=value;return true;}
    if(id==="wb-verdict"){w.reviewDraft.verdict=value;return true;}
    if(id==="wb-json-file"&&w.draft){
      const file=event.target.files?.[0],draft=w.draft;
      if(!file)return true;
      if(file.size>900*1024){w.error="JSON 文件超过 900 KiB。";render();return true;}
      void file.text().then(text=>{if(state.workbench===w&&w.draft===draft){draft.text=text;render();}}).catch(()=>{if(state.workbench===w&&w.draft===draft){w.error="无法读取文件。";render();}});
      return true;
    }
    return false;
  }
  async function rejectBatch(w) {
    const draft = w.batchDraft;
    if (!draft) return;
    const current = () => state.workbench === w && w.scope === projectKey() && w.batchDraft === draft && readView() === w.view;
    try {
      const body = batchRequest(state, w);
      if (!body) return;
      const receipt = await runMutation("requirement-batch-reject", async () =>
        checkBatchReceipt(await api.rejectRequirementInbox(body), body), {
        isCurrent: current,
        onSuccess: () => false,
        onError(error) { draft.error = error.message; },
      });
      if (receipt && current()) { w.batchDraft = null; await sync(true); }
    } catch (error) { if (current()) { draft.error = error.message; render(); } }
  }
  async function save(w,body){
    if(!usable()||state.pendingAction||state.snapshot.storage?.status==="read-only")return;
    const origin = w.decisionDraft;
    const sameDecision = () => body.kind !== "requirement-decision" || w.decisionDraft === origin;
    const write = async () => {
      const response = await api.saveWorkbenchRecord(body);
      if (body.kind === "requirement-decision") {
        const r = response?.record, p = r?.payload;
        if (r?.kind !== body.kind || r.project !== JSON.stringify([body.projectId, body.repo]) ||
            r.version !== body.expectedVersion + 1 || r.actor !== state.snapshot?.auth?.actor ||
            !p || !Object.entries(body.payload).every(([key,value]) => p[key] === value))
          throw Error("决定回执未核验，请重试原申请。");
      }
      return response;
    };
    const result=await runMutation("workbench-save",write,{
      isCurrent: () => state.workbench === w && w.scope === projectKey() && sameDecision(),
      onSuccess(){return false;},
      onError(error){
        if (state.workbench !== w || w.scope !== projectKey() || !sameDecision()) return;
        if (body.kind === "requirement-decision") {
          if (origin && (!error.status || error.status >= 500)) {
            origin.error = error.message;
            return;
          }
          w.decisionDraft = null;
        }
        if (body.kind === "review" && ["GITHUB_FORBIDDEN", "GITHUB_NOT_VISIBLE", "GITHUB_RATE_LIMITED", "WORKBENCH_UNCONFIGURED", "WORKBENCH_NOT_FOUND", "UPSTREAM_UNAVAILABLE", "UPSTREAM_FORMAT"].includes(error.code))
          flagGithubReadError(w, error, "detail");
        w.error=error.message;
      },
    });
    if(result&&state.workbench===w&&w.scope===projectKey()&&usable()&&sameDecision()){
      const selected=w.selected;
      w.draft=null;w.decisionDraft=null;w.reviewDraft=freshReview();w.error="";
      w.selected=w.view==="requirements"?selected:result.record?recordIdentity(result.record):selected;
      await sync(true);
    }
  }
  function currentRepairDraft(w) {
    const draft = w.findingDraft;
    const row = w.data?.items.find(item => item.id === draft.id);
    const reason = repairBlock(state, w, row);
    const source = state.snapshot?.integrations?.jenkins;
    if (reason || source.sourceId !== draft.sourceId || source.sourceFingerprint !== draft.sourceFingerprint) {
      w.findingDraft = null;
      w.findingFeedback = { error: reason || "Jenkins 来源已变化，请重新核对失败构建。" };
      render();
      return null;
    }
    return draft;
  }
  async function repairFinding(w, form) {
    if (state.pendingAction || !w?.findingDraft || form.dataset.id !== w.findingDraft.id) return;
    const draft = currentRepairDraft(w);
    if (!draft) return;
    if (form.elements.confirm?.checked !== true) return;
    const raw = form.elements.buildNumber.value.trim();
    const buildNumber = Number(raw);
    if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(buildNumber) || buildNumber < 1) {
      draft.error = "请输入正整数构建号。";
      render();
      return;
    }
    const g = generation;
    const current = () => isCurrent(w, g) && w.findingDraft === draft;
    const { sourceId, sourceFingerprint } = state.snapshot.integrations.jenkins;
    const result = await runMutation(
      "finding-repair",
      async () => repairReceipt(await api.repairMonitoringFinding(draft.id, {
        sourceId, sourceFingerprint, buildNumber,
      })),
      {
        isCurrent: current,
        onSuccess: () => false,
        onError(error) {
          if (current()) w.findingFeedback = { error: error.message };
        },
      },
    );
    if (!current()) return;
    w.findingDraft = null;
    if (result) w.findingFeedback = result;
    w.data = null;
    void sync(true);
    if (result?.taskId && !state.snapshot.tasks?.some(({task}) => task.id === result.taskId))
      void refreshSnapshot({ background: true });
  }
  function handleSubmit(event){
    const w=ensure(),id=event.target?.id;
    if (id === "wb-batch-form") {
      event.preventDefault();
      if (w) void rejectBatch(w);
      return true;
    }
    if (id === "wb-decision-form") {
      event.preventDefault();
      const b = w && decisionBinding(state,w), d = w?.decisionDraft;
      if (!b || !d || JSON.stringify(b) !== d.key || !["return","reject","submit","resubmit"].includes(d.action) || !d.note.trim()) return true;
      const {projectId,repo,expectedVersion,...version} = b;
      void save(w,{kind:"requirement-decision",projectId,repo,expectedVersion,
        payload:{...version,decision:d.action,note:d.note.trim()}});
      return true;
    }
    if (id === "wb-finding-form") {
      event.preventDefault();
      void repairFinding(w, event.target);
      return true;
    }
    if(w&&isAdvanced(w.tab)&&id?.startsWith("adv-")){event.preventDefault();void advancedSubmit(w,event.target);return true;}
    if(!w||!["wb-record-form","wb-review-form","wb-issue-draft-form","wb-issue-publish-form"].includes(id))return false;
    event.preventDefault();
    if(id==="wb-issue-publish-form"&&w.issuePublishConfirm&&w.issuePublishIntent&&w.issuePublishToken&&!w.loading&&
       w.issuePublishReceipt?.state!=="unknown"&&event.target.elements?.confirm?.checked===true){
      const token=w.issuePublishToken;w.issuePublishToken="";
      const {number,draftVersion,requestId}=w.issuePublishIntent,selection=w.selected;
      void (async()=>{
        const result=await runMutation("issue-publish",()=>api.publishIssueDraft({number,draftVersion,requestId,confirm:true},token),{
          onSuccess(){return false;},onError(error){if(state.workbench===w){w.error=error.message;w.issuePublishConfirm=false;render();}}
        });
        if(state.workbench!==w||w.selected!==selection||w.detail?.item.number!==number||!result)return;
        w.issuePublishReceipt=result;
        w.issuePublishConfirm=result.state==="unknown";
        if(result.state==="verified"){w.issueEditing=false;w.issueDraft=null;await sync(true);}
        render();
      })();
    }else if(id==="wb-issue-draft-form"&&w.issueEditing&&w.detail?.item&&!w.loading){
      const item=w.detail.item;
      if(w.editorBody.length>24000||item.bodyTruncated||item.bodyRedacted){w.error="草稿正文过长或来源不完整。";render();return true;}
      const body={number:item.number,expectedVersion:w.editorDraftVersion,baseHash:w.editorBaseHash||item.contractHash,baseUpdatedAt:w.editorBaseUpdatedAt||item.updatedAt,body:w.editorBody};
      void runMutation("issue-draft-save",()=>api.saveIssueDraft(body),{onSuccess(result){
        if(state.workbench===w&&w.detail?.item.number===item.number){w.issueDraft=result.draft;w.editorDraftVersion=result.draft.version;w.editorSaved=w.editorBody===result.draft.body&&w.editorBaseHash===result.draft.baseHash&&w.editorBaseUpdatedAt===result.draft.baseUpdatedAt;render();}
        return false;
      },onError(error){if(state.workbench===w){w.error=error.message;render();}}});
    }else if(id==="wb-record-form"&&w.draft&&recordTabs.has(w.tab)){
      try{
        if(w.draft.text.length>900*1024)throw Error("内容过长");
        const payload=JSON.parse(w.draft.text);
        void save(w,{kind:w.tab,key:w.draft.key,expectedVersion:w.draft.expectedVersion,payload});
      }catch{w.error="请输入有效且符合大小限制的 JSON。";render();}
    }else if(id==="wb-review-form"&&w.detail?.item&&w.reviews&&!w.loading&&!w.githubReadError){
      const item=w.detail.item,d=w.reviewDraft;
      const current=w.reviews.items.find(x=>x.payload.role===d.role&&x.payload.contractHash===item.contractHash&&x.payload.baselineSha===item.baselineSha);
      void save(w,{kind:"review",expectedVersion:current?.version??0,payload:{issueNumber:item.number,contractHash:item.contractHash,baselineSha:item.baselineSha,role:d.role,verdict:d.verdict,note:d.note}});
    }
    return true;
  }
  function advancedClick(w,action,b){
    if(action==="adv-live"){w.advancedUntil=null;w.advancedAfter=0;void sync(true);}
    else if(action==="adv-trace-reset"){w.advancedAfter=0;void sync(true);}
    else if(action==="adv-trace-next"){w.advancedAfter=Number(b.dataset.after)||0;void sync(true);}
    else if(action==="adv-workflow-pick"){w.advancedWorkflow=b.dataset.id;w.advancedAfter=0;w.advancedUntil=null;w.advancedDraft={};void sync(true);}
    else if(action==="adv-effect-pick"){w.advancedEffectId=b.dataset.id;w.advancedDraft={};render();}
    else if(action==="adv-span"){w.advancedSpan=b.dataset.id;render();}
    else if(action==="adv-sample"){w.advancedSample=b.dataset.id;render();}
    else if(action==="adv-case-page"){w.advancedCasePage=Math.max(1,Number(b.dataset.page)||1);render();}
    else if(action==="adv-radar-pick"){w.advancedRadarIndex=Number(b.dataset.index);w.advancedDraft={};render();}
    else if(action==="adv-job"){
      const id = b.dataset.id;
      if (w.view === "ai-metrics" && !w.data?.items.some(job => job.id === id && job.kind === "evaluation")) return;
      w.advancedDetail = null;
      const g=++generation;request?.abort();const ctrl=new AbortController();request=ctrl;w.loading=true;w.error="";w.advancedDraft={};w.advancedCasePage=1;w.advancedRadarIndex=null;render();
      void api.readAdvanced("job",{id},{signal:ctrl.signal}).then(data=>{
        if (!isCurrent(w,g)) return;
        if (data.id !== id || (w.view === "ai-metrics" && data.kind !== "evaluation"))
          throw new Error("读取的作业与选择不符。");
        w.advancedDetail=data;
      }).catch(err=>{
        if (!isCurrent(w,g)) return;
        if (err.status === 401) { requireAuthentication(err); render(); }
        else w.error=err.message;
      }).finally(()=>{if(isCurrent(w,g)){w.loading=false;render();}});
    }
  }
  async function advancedSubmit(w,form){
    const d=Object.fromEntries(new FormData(form));
    if(form.id==="adv-trace-form"){w.advancedWorkflow=String(d.workflow||"").trim();w.advancedAfter=0;w.advancedUntil=null;w.advancedDraft={};await sync(true);return;}
    if(!usable()||state.pendingAction||state.snapshot.storage?.status==="read-only"||!Object.hasOwn(d,"confirm"))return;
    let kind,body;
    if(form.id==="adv-enqueue-form"){
      kind="enqueue";const profile=w.advancedDraft.profile||form.querySelector("#adv-profile")?.value;
      const taskId=w.advancedDraft.taskId||form.querySelector("#adv-task")?.value||undefined;
      const signature=JSON.stringify([profile,taskId]);
      if(w.advancedSignature!==signature){w.advancedRequestId=null;w.advancedSignature=signature;}
      w.advancedRequestId ||= crypto.randomUUID();
      body={profile,taskId,requestId:w.advancedRequestId};
    }else if(form.id==="adv-effect-form"){
      kind=form.querySelector("#adv-effect-kind")?.value||"zentao-sync";body={confirm:true,jobId:d.jobId,caseId:Number(d.caseId),caseVersion:Number(d.caseVersion),...(d.bugId?{bugId:Number(d.bugId)}:{})};
    }else if(form.id==="adv-radar-form"){
      kind="radar-register";body={confirm:true,jobId:w.advancedDetail.id,index:Number(d.index),title:d.title,requirements:d.requirements,acceptance:d.acceptance,tests:d.tests,impact:d.impact};
    }else if(form.id==="adv-reconcile-form"){kind="reconcile-job";body={confirm:true,id:w.advancedDetail.id,note:d.note};}
    else if(form.id==="adv-cancel-job-form"){kind="cancel-job";body={confirm:true,id:w.advancedDetail.id};}
    else if(form.id==="adv-reconcile-effect-form"){kind="reconcile-effect";body={confirm:true,id:w.advancedEffectId,outcome:form.querySelector("#adv-effect-outcome").value,note:d.note};}
    if(!kind)return;
    const result=await runMutation("advanced-"+kind,()=>api.writeAdvanced(kind,body),{onSuccess(){return false;},onError(error){if(state.workbench===w)w.error=error.message;}});
    if(result&&state.workbench===w){
      w.advancedDraft={};w.advancedRequestId=null;w.error="";
      if(kind==="reconcile-job"||kind==="cancel-job"||kind==="enqueue")w.advancedDetail=result;
      await sync(true);
    }
  }
  return {reset,sync,selectTask,handleClick,handleInput,handleChange,handleSubmit,handleToggle};
}
