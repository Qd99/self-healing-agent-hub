import assert from "node:assert/strict";
import test from "node:test";
import { publicTask } from "../apps/healing-hub/src/console-domain.mjs";
import { renderDelivery } from "../apps/console/public/v20/domains/operations/index.js";
import { openFormalCandidate } from "./fixtures/delivery-b-formal-import.mjs";
import { buildPair, delivered, facts, observation, project, runtimeBytes, scope, selection } from "./fixtures/delivery-b-evidence.mjs";

const taskHref = (id) => "#tasks/" + id;
const view = (s, options = {}) => renderDelivery(s, { taskHref, ...options });
const text = (html) => html.replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/\s+/g, " ").trim();
// This is a markup-level check, not a simulated browser. It reads the compact
// projection, deliberately ignoring contents of closed evidence disclosures.
function compact(html) {
  return html.replace(/<details\b[^>]*>\s*(<summary\b[^>]*>[\s\S]*?<\/summary>)[\s\S]*?<\/details>/gi, "$1")
    .replace(/<form\b[^>]*>[\s\S]*?<\/form>/gi, (x) => x.replace(/<select\b[^>]*>[\s\S]*?<\/select>/gi, ""));
}
const escaped = (s) => s.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&");
function containsCount(html, matches, total) {
  const s = text(html), pair = new RegExp("(?:^|[^0-9])" + matches + "\\s*[/／]\\s*" + total + "(?:$|[^0-9])");
  const words = new RegExp("(?:显示|匹配|命中)\\s*" + matches + "(?:\\s*条)?[^0-9]{0,18}(?:共|总数)\\s*" + total + "(?!\\d)");
  return pair.test(s) || words.test(s);
}
function rowWith(html, title) {
  // Semantically tabular, list-based and button-as-row arrangements are all acceptable.
  const groups = [
    ...html.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi),
    ...html.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi),
    ...html.matchAll(/<(?:div|article)\b[^>]*role=["']row["'][^>]*>[\s\S]*?<\/(?:div|article)>/gi),
    ...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/gi),
  ];
  return groups.map((m) => m[0]).find((m) => text(m).includes(title));
}
async function ordinarySnapshot(t) {
  const h = await openFormalCandidate(t, { checkCi: true, prNumber: 921, inventory(binding) {
    const first = buildPair(binding), second = buildPair(binding, { buildNumber: 42, runtime: runtimeBytes(true) });
    return { ...facts(first, second), targets: [selection(second)], observations: [observation(first)] };
  } });
  let snap;
  try { snap = await h.service.readDelivery(scope(project)); } finally { await h.close(); }
  const [current] = snap.tasks, legacy = publicTask(delivered(3));
  assert.equal(current.result.changes.pr, 921);
  assert.equal(legacy.result.changes.pr, 17);
  assert.equal(legacy.deliveryBinding.policyOrigin.reasonCode, "policy-origin-missing");
  return { current, legacy, snapshot: { ...snap, tasks: [current, legacy] } };
}

test("A overview reports matched versus local eligible total and distinguishes both zero states", async (t) => {
  const { snapshot, current, legacy } = await ordinarySnapshot(t);
  const all = view(snapshot), hit = view(snapshot, { deliveryQuery: "#921", deliveryStatus: "passed" });
  const miss = view(snapshot, { deliveryQuery: "#408" }), empty = view({ ...snapshot, tasks: [] });
  assert.ok(text(all).includes(current.title) && text(all).includes(legacy.title));
  assert.ok(text(hit).includes(current.title) && !text(hit).includes(legacy.title));
  assert.ok(!text(miss).includes(current.title) && !text(empty).includes(legacy.title));
  const results = [containsCount(all, 2, 2), containsCount(hit, 1, 2), containsCount(miss, 0, 2), containsCount(empty, 0, 0)];
  assert.deepEqual(results, [true, true, true, true], "expected displayed/eligible 2/2, 1/2, 0/2 and 0/0 (not page numbers)");
  assert.match(text(miss), /没有匹配|无匹配|未匹配|无符合|没有符合/);
  assert.match(text(empty), /暂无交付|没有交付|无交付记录|尚无交付|还没有交付/);
});

test("A overview has one selectable summary for each real task without opening its evidence", async (t) => {
  const { snapshot, current, legacy } = await ordinarySnapshot(t), html = compact(view(snapshot));
  assert.doesNotMatch(view(snapshot), /aria-selected=["']true["']|<details\b[^>]*\sopen(?:\s|=|>)/i, "no selected row or expanded proof on initial read");
  for (const item of [current, legacy]) {
    const row = rowWith(html, item.title);
    assert.ok(row, "each eligible item needs its own compact row: " + item.title);
    assert.match(text(row), new RegExp("#?\\s*" + item.result.changes.pr + "\\b"));
    assert.match(text(row), new RegExp(escaped(item.result.changes.commit.slice(0, 7)), "i"));
    assert.ok(/<button\b|role=["']button["']|<a\b[^>]*\bhref=/i.test(row), "an accessible activation control belongs to this row");
    assert.ok(!text(row).includes(item.proposal.contentHash), "full candidate proof is not an overview column");
  }
});

test("A overview keeps a verified package distinct from the selected build's unobserved runtime", async (t) => {
  const { snapshot, current, legacy } = await ordinarySnapshot(t);
  assert.equal(current.verification.status, "passed");
  assert.deepEqual(current.deliveryEvidence.artifacts.map(a => a.ref.buildNumber).sort(), [41, 42]);
  assert.deepEqual(current.deliveryEvidence.environments.map(e => [e.target.state, e.target.ref.buildNumber, e.runtime.state]), [["selected", 42, "unverified"]]);
  const html = compact(view(snapshot)), a = rowWith(html, current.title), b = rowWith(html, legacy.title);
  assert.ok(a && b, "current and historical projections each need a summary carrying their own independent states");
  assert.match(text(a), /通过/);
  assert.match(text(a), /已核验|已验证/);
  assert.match(text(a), /未核验|未验证|待核验/);
  assert.match(text(b), /未核验|未验证|未知|待核验/);
  assert.doesNotMatch(text(b), /CI\s*通过|制品已核验|运行已核验/);
});
