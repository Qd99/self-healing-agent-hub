import assert from "node:assert/strict";
import test from "node:test";
import { compareTestSummaries as compare } from "../packages/framework/src/test-summary-diff.mjs";

const eq = (id = "one", expected = 4, subject = "fixture count") => ({
  id,
  subject,
  operator: "equals",
  expected,
});
const present = (id = "one", subject = "fixture count") => ({
  id,
  subject,
  operator: "present",
});
const unknown = (id = "one") => ({
  id,
  subject: "fixture count",
  operator: "custom",
});
const row = (id = "item", mode = "run", assertions = [eq()]) => ({
  id,
  mode,
  assertions,
});
const book = (...cases) => ({ cases });
const f = (reason, caseId = null, assertionId = null) => ({
  reason,
  caseId,
  assertionId,
});
const report = (verdict, findings = []) => ({
  mode: "advisory-only",
  verdict,
  findings,
});
const ok = report("no-regression-observed");
const blocked = (...findings) => report("blocked", findings);
const review = (...findings) => report("needs-review", findings);
const single = (assertions) => book(row("item", "run", assertions));

test("equal totals do not hide a removed case or duplicate child removals", () => {
  assert.deepEqual(
    compare(book(row("old")), book(row("new"))),
    blocked(f("case-removed", "old")),
  );
});

test("an assertion replacement is still a removal when counts stay equal", () => {
  assert.deepEqual(
    compare(single([eq("a")]), single([eq("b")])),
    blocked(f("assertion-removed", "item", "a")),
  );
});

test("identical assertion ids in different cases retain separate evidence", () => {
  const first = book(row("a"), row("b"));
  const second = book(row("b"), row("a", "run", [eq("new")]));
  assert.deepEqual(
    compare(first, second),
    blocked(f("assertion-removed", "a", "one")),
  );
});

for (const [before, after, reason] of [
  ["run", "run", null],
  ["run", "skip", "skip-introduced"],
  ["run", "only", "only-introduced"],
  ["skip", "run", null],
  ["skip", "skip", null],
  ["skip", "only", "only-introduced"],
  ["only", "run", null],
  ["only", "skip", "skip-introduced"],
  ["only", "only", null],
]) {
  test(`mode change ${before} to ${after} only flags introduced restrictions`, () => {
    const r = compare(book(row("item", before)), book(row("item", after)));
    assert.deepEqual(r, reason ? blocked(f(reason, "item")) : ok);
  });
}

test("new restricted cases differ from new ordinary cases", () => {
  for (const [mode, reason] of [
    ["run", null],
    ["skip", "skip-introduced"],
    ["only", "only-introduced"],
  ]) {
    assert.deepEqual(
      compare(book(row("base")), book(row("base"), row("new", mode))),
      reason ? blocked(f(reason, "new")) : ok,
    );
  }
});

test("switching equals to present on the same subject weakens it", () => {
  assert.deepEqual(
    compare(single([eq()]), single([present()])),
    blocked(f("assertion-weakened", "item", "one")),
  );
});

test("adding a known assertion and strengthening present to equals are both ordinary", () => {
  assert.deepEqual(
    compare(single([present()]), single([eq(), present("added")])),
    ok,
  );
});

test("changed subject is a review, not an inferred weakening", () => {
  assert.deepEqual(
    compare(single([eq()]), single([present("one", "different field")])),
    review(f("subject-changed", "item", "one")),
  );
});

test("expected values compare by type and value without echoing content", () => {
  for (const [oldValue, newValue] of [
    [0, false],
    [null, "null"],
    [4, "4"],
    ["before fixture", "after fixture"],
    [1.25, 1.26],
    ["", " "],
  ]) {
    assert.deepEqual(
      compare(single([eq("one", oldValue)]), single([eq("one", newValue)])),
      review(f("expected-changed", "item", "one")),
    );
  }
  for (const value of [null, false, 0, 0.25, "", "x".repeat(256)]) {
    assert.deepEqual(
      compare(single([eq("one", value)]), single([eq("one", value)])),
      ok,
    );
  }
});

test("unknown operators on a shared assertion are reviewed once", () => {
  for (const [a, b] of [
    [unknown(), eq()],
    [eq(), unknown()],
    [unknown(), unknown()],
    [unknown(), { ...unknown(), expected: 1 }],
  ]) {
    assert.deepEqual(
      compare(single([a]), single([b])),
      review(f("unknown-operator", "item", "one")),
    );
  }
});

test("a determinate removal and unrecognised operator both remain visible", () => {
  assert.deepEqual(
    compare(single([eq("gone"), unknown("odd")]), single([unknown("odd")])),
    blocked(
      f("assertion-removed", "item", "gone"),
      f("unknown-operator", "item", "odd"),
    ),
  );
});

test("empty catalogs are not interpreted as positive proof", () => {
  assert.deepEqual(compare(book(), book()), review(f("empty-catalog")));
  assert.deepEqual(compare(book(), book(row())), review(f("empty-catalog")));
  assert.deepEqual(
    compare(book(row()), book()),
    blocked(f("empty-catalog"), f("case-removed", "item")),
  );
});

test("empty assertions only count against runnable or focused after cases", () => {
  for (const mode of ["run", "only", "skip"]) {
    const s = book(row("item", mode, []));
    assert.deepEqual(
      compare(s, s),
      mode === "skip" ? ok : review(f("empty-assertions", "item")),
    );
  }
});

test("invalid sides are marked once without reporting apparent deletions", () => {
  const good = book(row());
  for (const bad of [
    null,
    [],
    { cases: null },
    { cases: [], note: 1 },
    book({ ...row(), mode: "unknown" }),
    book({ ...row(), note: "demo" }),
    book(row("case", "run", [{ ...eq(), note: "extra" }])),
    single([{ id: "one", subject: "fixture", operator: "equals" }]),
    single([{ ...present(), expected: null }]),
    single([eq("a", Number.NaN)]),
    single([eq("a", Infinity)]),
    single([eq("a", "x".repeat(257))]),
    single([eq("a", {})]),
    single([eq("a", [])]),
    book(row(" ", "run")),
    book(row("a".repeat(65))),
    single([eq(" a")]),
    single([eq("a".repeat(65))]),
    single([eq("a", 0, "x".repeat(129))]),
    single([{ ...unknown(), operator: "x".repeat(33) }]),
  ]) {
    assert.deepEqual(compare(bad, good), review(f("invalid-before")));
    assert.deepEqual(compare(good, bad), review(f("invalid-after")));
    assert.deepEqual(
      compare(bad, bad),
      review(f("invalid-after"), f("invalid-before")),
    );
  }
});

test("case and assertion identity duplicates prevent cross-side deletion inference", () => {
  for (const [bad, issue] of [
    [book(row("C"), row("C")), "duplicate-case-id"],
    [single([eq("dup"), present("dup")]), "duplicate-assertion-id"],
  ]) {
    const good = book(row("other"));
    for (const [before, after, side] of [
      [bad, good, "before"],
      [good, bad, "after"],
    ]) {
      const r = compare(before, after);
      assert.equal(r.verdict, "needs-review");
      assert.deepEqual(
        r.findings.map((v) => v.reason),
        [issue + "-" + side],
      );
    }
  }
});

test("published size and UTF-16 width ceilings are inclusive", () => {
  const c = Array.from({ length: 128 }, (_, i) => row("c" + i));
  const a = Array.from({ length: 64 }, (_, i) => eq("a" + i));
  const max = book(
    row("X".repeat(64), "run", [
      eq("Y".repeat(64), "k".repeat(256), "Z".repeat(128)),
    ]),
  );
  for (const s of [book(...c), single(a), max])
    assert.deepEqual(compare(s, s), ok);
  for (const bad of [
    book(...c, row("more")),
    single([...a, eq("more")]),
    single([eq("a".repeat(63) + "😀")]),
  ])
    assert.deepEqual(compare(book(row()), bad), review(f("invalid-after")));
});

test("report sorting uses canonical UTF-16 order rather than input or locale order", () => {
  const names = ["z", "ä", "A", "Z"];
  const before = book(...names.map((n) => row(n, "run", [eq("b"), eq("A")])));
  const reversed = book(
    ...before.cases
      .toReversed()
      .map((c) => ({ ...c, assertions: c.assertions.toReversed() })),
  );
  const after = book(...names.map((n) => row(n, "run", [eq("new")])));
  const wanted = blocked(
    ...["A", "Z", "z", "ä"].flatMap((id) =>
      ["A", "b"].map((a) => f("assertion-removed", id, a)),
    ),
  );
  assert.deepEqual(compare(before, after), wanted);
  assert.deepEqual(
    compare(reversed, book(...after.cases.toReversed())),
    wanted,
  );
});

test("comparing frozen inputs repeatedly neither mutates inputs nor returns raw values", () => {
  const freeze = (x) => {
    if (x && typeof x === "object") {
      Object.values(x).forEach(freeze);
      Object.freeze(x);
    }
    return x;
  };
  const before = freeze(
    single([eq("one", "fixture original", "fixture subject")]),
  );
  const after = freeze(
    single([eq("one", "fixture revised", "fixture subject")]),
  );
  const expected = review(f("expected-changed", "item", "one"));
  const first = compare(before, after);
  assert.deepEqual(first, expected);
  assert.deepEqual(compare(after, before), expected);
  assert.deepEqual(compare(before, after), first);
});

test("removals report only the removed identity even for custom comparators", () => {
  assert.deepEqual(
    compare(single([unknown("lost"), eq("kept")]), single([eq("kept")])),
    blocked(f("assertion-removed", "item", "lost")),
  );
  assert.deepEqual(
    compare(
      book(row("gone", "run", [unknown("odd")]), row("kept")),
      book(row("kept")),
    ),
    blocked(f("case-removed", "gone")),
  );
});

test("a new unknown assertion in an old or new case needs manual interpretation", () => {
  assert.deepEqual(
    compare(single([eq()]), single([eq(), unknown("new")])),
    review(f("unknown-operator", "item", "new")),
  );
  assert.deepEqual(
    compare(book(row()), book(row(), row("new", "run", [unknown()]))),
    review(f("unknown-operator", "new", "one")),
  );
});

test("an unknown operator wins over a simultaneous change of subject and value", () => {
  assert.deepEqual(
    compare(
      single([eq()]),
      single([{ ...unknown(), subject: "other", expected: "updated" }]),
    ),
    review(f("unknown-operator", "item", "one")),
  );
});

test("preflight preserves all valid duplicate locations across both sides", () => {
  const old = book(
    row("b", "run", [eq("q"), eq("q"), eq("q")]),
    row("a"),
    row("a"),
  );
  const next = book(row("c", "run", [eq("x"), present("x")]), row("c"));
  assert.deepEqual(
    compare(old, next),
    review(
      f("duplicate-case-id-before", "a"),
      f("duplicate-assertion-id-before", "b", "q"),
      f("duplicate-case-id-after", "c"),
      f("duplicate-assertion-id-after", "c", "x"),
    ),
  );
});

test("a structurally invalid side suppresses its own duplicate diagnoses only", () => {
  const old = book(row("duplicate"), row("duplicate"), {
    ...row("bad"),
    mode: "none",
  });
  const next = book(row("dupe"), row("dupe"));
  assert.deepEqual(
    compare(old, next),
    review(f("invalid-before"), f("duplicate-case-id-after", "dupe")),
  );
});
