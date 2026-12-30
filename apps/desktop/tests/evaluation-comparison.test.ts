import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import type { EvalRun } from "@dev-agent/agent-core";

const comparison = () => import("../dist/evaluation-comparison.js");
const ids = ["merge-ranges", "cart-total", "group-expenses", "sort-releases"];
const models = [{ id: "default", label: "ollama/first" }, { id: "new-name", label: "openai/second" }];

function run(day: number, outcomes: string[][]): EvalRun {
  const time = new Date(Date.UTC(2026, 8, day)).toISOString();
  return {
    suite: "js-functions-v1", runId: "eval-" + randomUUID(), status: "completed", updatedAt: time, startedAt: time,
    maxOutputTokens: 4096, timeoutMs: 240000, effort: "deep", maxAttempts: 2, caseIds: ids,
    models: outcomes.map((list, i) => ({
      ...models[i], id: "old-" + i,
      report: {
        status: "completed", total: 4, passed: 4, durationMs: 500, totalTokens: 250, unknownUsage: 0,
        results: list.map((outcome, j) => ({
          id: ids[j], status: outcome === "pass" ? "passed" : "failed",
          category: ["bugfix", "bugfix", "feature", "refactor"][j],
          ...(outcome === "pass" ? {} : outcome === "retry" ? { retryFailure: "provider-error", reason: "incorrect" } : { reason: outcome }),
        })),
      },
    })),
  } as unknown as EvalRun;
}

test("same-condition comparison aligns by provider/model and case, never counts unjudged cases as improvements or regressions", async () => {
  const { compareCodingRuns } = await comparison();
  const base = run(1, [["incorrect", "pass", "pass", "retry"], ["provider-timeout", "regression", "pass", "pass"]]);
  const next = run(2, [["pass", "regression", "pass", "pass"], ["pass", "pass", "output-limit", "sandbox-unavailable"]]);
  next.models[1].report = { ...next.models[1].report, unknownUsage: 1 };
  next.models.reverse();
  const diff = compareCodingRuns(base, next);
  assert.equal(diff.status, "comparable");
  if (diff.status !== "comparable") return;
  assert.equal(diff.baselineId, base.runId);
  assert.deepEqual(diff.summary, { improved: 2, regressed: 1, unchanged: 1, unjudged: 4 });
  const first = diff.models.find(row => row.label === "ollama/first");
  assert.deepEqual(first.cases.map(row => row.change), ["improved", "regressed", "unchanged", "unjudged"]);
  assert.equal(first.cases[3].before, "unjudged");
  assert.equal(first.cases[3].after, "passed");
  assert.equal(diff.models.find(row => row.label === "openai/second").tokenDelta, null);
  assert.equal(diff.categories?.length, 2);
  assert.equal(diff.categories?.reduce((total, row) => total
    + row.categories.reduce((sum, category) => sum + category.improved + category.regressed + category.unchanged + category.unjudged, 0), 0), 8);
  assert.doesNotMatch(JSON.stringify(diff), /old-0|old-1/);
});

test("a different effort, time or token limit, attempt count, model, suite or case set blocks regression claims", async () => {
  const { compareCodingRuns } = await comparison();
  const base = run(1, [["pass", "pass", "pass", "pass"]]);
  const next = run(2, [["incorrect", "incorrect", "incorrect", "regression"]]);
  for (const [key, changed] of Object.entries({
    effort: "fast", maxAttempts: 3, maxOutputTokens: 1536, timeoutMs: 90000, suite: "future-suite",
    models: [{ ...next.models[0], label: "openai/first" }], caseIds: ids.slice(0, 2), status: "cancelled",
    runId: base.runId,
  })) {
    const diff = compareCodingRuns(base, { ...next, [key]: changed });
    assert.equal(diff.status, "incompatible", key);
    if (diff.status === "incompatible") assert.ok(diff.differences.includes(key as any), key);
    assert.equal("summary" in diff, false);
  }
});

test("auto comparison finds the latest matching earlier baseline and never substitutes an expired explicit one", async () => {
  const { compareToPrevious } = await comparison();
  const old = run(1, [["pass", "pass", "pass", "pass"]]);
  const recent = run(2, [["pass", "pass", "pass", "pass"]]);
  const unlike = { ...recent, runId: "eval-" + randomUUID(), effort: "fast" as const };
  const next = run(4, [["incorrect", "pass", "pass", "pass"]]);
  const later = run(5, [["pass", "pass", "pass", "pass"]]);
  const history = [later, next, unlike, recent, old];
  assert.equal(compareToPrevious(next, history)?.baselineId, recent.runId);
  assert.equal(compareToPrevious({ ...next, repeatOf: old.runId }, history)?.baselineId, old.runId);
  assert.equal(compareToPrevious({ ...next, repeatOf: old.runId }, [next, recent]), undefined);
  assert.equal(compareToPrevious({ ...next, status: "running" }, history), undefined);
  assert.equal(compareToPrevious(old, history), undefined);
});

test("repeat resolves every original concrete model, preserves both limits and binds confirmation to immutable outcomes", async () => {
  const { prepareRepeat } = await comparison();
  const original = run(1, [["pass", "pass", "pass", "pass"], ["pass", "pass", "pass", "pass"]]);
  const value = prepareRepeat(original, models);
  assert.deepEqual(value.modelIds, ["default", "new-name"]);
  assert.deepEqual(value.caseIds, ids);
  assert.equal(value.timeoutMs, 240000);
  assert.equal(value.extendedOutput, true);
  assert.equal(value.maxCalls, 16);
  assert.equal(value.effort, "deep");
  assert.match(value.revision, /^[0-9a-f]{64}$/u);
  assert.notEqual(prepareRepeat({ ...original, timeoutMs: 240100 }, models).revision, value.revision);
  assert.notEqual(prepareRepeat(original, [models[0], { ...models[1], id: "other" }]).revision, value.revision);
  assert.equal(prepareRepeat(original, [models[0], { id: "old-1", label: "openai/replacement" }]), undefined);
  assert.equal(prepareRepeat({ ...original, status: "running" }, models), undefined);
  Object.assign(original.models[0].report.results[0], { status: "failed", reason: "incorrect" });
  assert.notEqual(prepareRepeat(original, models).revision, value.revision);
});
