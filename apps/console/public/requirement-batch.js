import { button, e } from "./workbench-view-kit.js";
import { workbenchScope } from "./workbench-model.js";

export function batchCandidates(state, w) {
  const project = state.snapshot?.project;
  const actor = state.snapshot?.auth?.actor;
  const data = w.data;
  if (
    state.view !== "approvals" ||
    state.approvalScope !== "requirements" ||
    state.mode !== "live" ||
    !project ||
    !actor ||
    !state.snapshot.csrfToken ||
    !state.snapshot.capabilities?.approve ||
    state.snapshot.storage?.status === "read-only" ||
    state.authRequired ||
    state.authPending ||
    state.stale ||
    state.error ||
    state.pendingAction ||
    state.loading ||
    state.refreshing ||
    w.loading ||
    w.error ||
    w.githubReadError ||
    w.scope !== workbenchScope(state) ||
    data?.source !== "local-inbox" ||
    data.actor !== actor ||
    data.repo !== project.repo ||
    data.projectId !== project.id ||
    !Array.isArray(data.items) ||
    data.items.length > 10
  )
    return [];
  return data.items.filter(
    (row) =>
      row.state === "open" &&
      Number.isSafeInteger(row.number) &&
      row.number > 0 &&
      Number.isSafeInteger(row.expectedVersion) &&
      row.expectedVersion > 0 &&
      /^[a-f0-9]{64}$/.test(row.contractHash) &&
      /^[a-f0-9]{40}$/.test(row.baselineSha),
  );
}

export function renderBatchDecisions(state, w) {
  const rows = batchCandidates(state, w);
  const draft = w.batchDraft;
  if (!draft)
    return `<div class="rw-decisions">
    ${button("批量批准", "wb-unavailable", 'title="需逐项授权及派活事务"', "default", true)}
    ${button("批量拒绝", "wb-batch-open", "", "default", !rows.length)}</div>`;
  const pending = Boolean(state.pendingAction);
  return `<form id="wb-batch-form" class="wb-form"><fieldset ${draft.body || pending ? "disabled" : ""}>
    <legend>选择本页待办</legend>${draft.rows.map((row) => `<label><input type="checkbox" name="issueNumber" value="${row.number}" ${draft.selected.includes(row.number) ? "checked" : ""}> #${row.number} · ${e(row.title)}</label>`).join("")}
    <label for="wb-batch-note">共同拒绝理由（必填）</label><textarea id="wb-batch-note" maxlength="500" required>${e(draft.note)}</textarea></fieldset>
    ${draft.notice ? `<p class="wb-note">${e(draft.notice)}</p>` : ""}
    ${draft.error ? `<p class="wb-error" role="alert">${e(draft.error)}</p>` : ""}
    <div class="rw-decisions"><button type="submit" class="ui-button ui-button-danger" ${pending || !rows.length ? "disabled" : ""}>${draft.body ? "重试原请求" : "确认批量拒绝"}</button>${button("取消", "wb-batch-cancel", "", "default", pending)}</div></form>`;
}

export function batchRequest(state, w) {
  const rows = batchCandidates(state, w);
  const draft = w.batchDraft;
  if (!rows.length || !draft) return null;
  if (draft.body) return draft.body;
  const note = draft.note.trim();
  const selected = draft.rows.filter((row) =>
    draft.selected.includes(row.number),
  );
  if (!note || !selected.length || note.length > 500)
    throw Error("请选择待办并填写拒绝理由。");
  const items = selected.map((row) => {
    if (
      !rows.some(
        (current) =>
          current.number === row.number &&
          current.expectedVersion === row.expectedVersion &&
          current.contractHash === row.contractHash &&
          current.baselineSha === row.baselineSha,
      )
    )
      throw Error("待办版本已变化，请重新读取。");
    return {
      issueNumber: row.number,
      contractHash: row.contractHash,
      baselineSha: row.baselineSha,
      expectedVersion: row.expectedVersion,
    };
  });
  const { id: projectId, repo } = state.snapshot.project;
  const requestId =
    globalThis.crypto.randomUUID?.() ||
    Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  return (draft.body = { requestId, projectId, repo, note, items });
}

export function checkBatchReceipt(value, body) {
  if (
    value?.requestId !== body.requestId ||
    !Array.isArray(value.decisions) ||
    value.decisions.length !== body.items.length ||
    !body.items.every((item) =>
      value.decisions.some(
        (d) =>
          d.issueNumber === item.issueNumber &&
          d.version === item.expectedVersion + 1,
      ),
    )
  )
    throw Error("批拒回执与申请不符，请核对后重试原请求。");
  return value;
}
