import assert from "node:assert/strict";
import test from "node:test";
import type { EvalRun } from "@dev-agent/agent-core";

const summaryModule = () => import("../dist/evaluation-summary.js");
const caseIds = ["merge-ranges", "cart-total", "balanced-brackets", "dedupe-events"];

function result(id: string, category: string, overrides: Record<string, unknown> = {}) {
  return {
    id, category, status: "passed", passedChecks: 6, totalChecks: 6,
    attempts: 1, durationMs: 10, regressions: 0,
    promptTokens: 6, completionTokens: 4, totalTokens: 10, unknownUsage: 0,
    ...overrides,
  };
}

function run(results: Record<string, unknown>[]): EvalRun {
  return {
    suite: "js-functions-v1", runId: "eval-12345678-abcd-4123-8abc-123456789abc",
    status: "completed", startedAt: "2026-12-31T00:00:00.000Z", updatedAt: "2026-12-31T00:00:01.000Z",
    durationMs: 100, caseIds, maxAttempts: 2, effort: "balanced", timeoutMs: 90000, maxOutputTokens: 1536,
    models: [{
      id: "default", label: "ollama/one",
      report: {
        status: "completed", total: 4, passed: 1, firstPass: 1, successRate: 0.25, firstPassRate: 0.25,
        completed: 4, regressions: 1, attempts: 5, promptTokens: 0, completionTokens: 0, totalTokens: 0,
        unknownUsage: 0, durationMs: 100, costUsd: 0, unjudged: 0, bugfixRate: null, results,
      },
    }],
  } as unknown as EvalRun;
}

const baseResults = [
  result("merge-ranges", "bugfix", { promptTokens: 6, completionTokens: 4, totalTokens: 10, durationMs: 10 }),
  result("cart-total", "bugfix", { status: "failed", reason: "incorrect", attempts: 2, regressions: 1,
    promptTokens: 12, completionTokens: 8, totalTokens: 20, durationMs: 20, unknownUsage: 1 }),
  result("balanced-brackets", "feature", { status: "failed", reason: "provider-timeout",
    promptTokens: 4, completionTokens: 1, totalTokens: 5, durationMs: 30, unknownUsage: 1 }),
  result("dedupe-events", "refactor", { attempts: 2, promptTokens: 8, completionTokens: 2, totalTokens: 10, durationMs: 40 }),
];

test("category aggregates summarize selected totals and every recorded outcome per model", async () => {
  const { summarizeEvaluationByCategory, formatCategoryBreakdown } = await summaryModule();
  const [model] = summarizeEvaluationByCategory(run(baseResults));
  assert.equal(model.label, "ollama/one");
  const bugfix = model.categories.find(row => row.category === "bugfix")!;
  assert.deepEqual(
    [bugfix.total, bugfix.recorded, bugfix.passed, bugfix.firstPass, bugfix.failed, bugfix.unjudged],
    [2, 2, 1, 1, 1, 0]
  );
  assert.deepEqual(
    [bugfix.regressions, bugfix.attempts, bugfix.durationMs, bugfix.totalTokens, bugfix.unknownUsage],
    [1, 3, 30, 30, 1]
  );
  const feature = model.categories.find(row => row.category === "feature")!;
  assert.deepEqual([feature.passed, feature.failed, feature.unjudged, feature.recorded], [0, 0, 1, 1]);
  const refactor = model.categories.find(row => row.category === "refactor")!;
  assert.deepEqual([refactor.passed, refactor.firstPass, refactor.attempts], [1, 0, 2]);
  const line = formatCategoryBreakdown(model);
  assert.match(line, /bugfix 1\/2/);
  assert.match(line, /feature 0\/1 \(1 unjudged\)/);
});

test("category comparison aligns by model, case order and category without counting unjudged changes", async () => {
  const { compareEvaluationCategories, compareEvaluationCategoryLines } = await summaryModule();
  const after = run([
    result("merge-ranges", "bugfix", { status: "failed", reason: "regression" }),
    result("cart-total", "bugfix", { attempts: 2 }),
    result("balanced-brackets", "feature"),
    result("dedupe-events", "refactor", { attempts: 2 }),
  ]);
  const comparison = compareEvaluationCategories(run(baseResults), after)!;
  assert.equal(comparison.length, 1);
  const categories = comparison[0]!.categories;
  assert.deepEqual(categories.find(row => row.category === "bugfix"), {
    category: "bugfix", total: 2, improved: 1, regressed: 1, unchanged: 0, unjudged: 0,
  });
  assert.deepEqual(categories.find(row => row.category === "feature"), {
    category: "feature", total: 1, improved: 0, regressed: 0, unchanged: 0, unjudged: 1,
  });
  assert.deepEqual(categories.find(row => row.category === "refactor"), {
    category: "refactor", total: 1, improved: 0, regressed: 0, unchanged: 1, unjudged: 0,
  });
  const lines = compareEvaluationCategoryLines(comparison);
  assert.match(lines[0] ?? "", /ollama\/one · bugfix: 1 improved · 1 regressed/);
  assert.match(lines[1] ?? "", /feature: 0 improved · 0 regressed · 0 unchanged · 1 unjudged/);
});
