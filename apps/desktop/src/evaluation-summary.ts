import { codingEvalTasks, isUnjudgedEval, type CodingEvalResult, type EvalRun } from "@dev-agent/agent-core";
import type { CodingTaskCategory } from "@dev-agent/model";

const categories: readonly CodingTaskCategory[] = ["bugfix", "feature", "refactor"];

export interface EvaluationCategorySummary {
  readonly category: CodingTaskCategory;
  readonly total: number;
  readonly recorded: number;
  readonly passed: number;
  readonly firstPass: number;
  readonly failed: number;
  readonly unjudged: number;
  readonly regressions: number;
  readonly attempts: number;
  readonly durationMs: number;
  readonly totalTokens: number;
  readonly unknownUsage: number;
}

export interface EvaluationModelCategorySummary {
  readonly label: string;
  readonly categories: readonly EvaluationCategorySummary[];
}

export interface EvaluationCategoryComparison {
  readonly category: CodingTaskCategory;
  readonly total: number;
  readonly improved: number;
  readonly regressed: number;
  readonly unchanged: number;
  readonly unjudged: number;
}

export interface EvaluationModelCategoryComparison {
  readonly label: string;
  readonly categories: readonly EvaluationCategoryComparison[];
}

function outcome(result: CodingEvalResult): "passed" | "failed" | "unjudged" {
  if (isUnjudgedEval(result) || result.retryFailure !== undefined || result.status === "cancelled") return "unjudged";
  return result.status === "passed" ? "passed" : "failed";
}

function selectedCategoryCounts(run: EvalRun): Map<CodingTaskCategory, number> {
  const counts = new Map<CodingTaskCategory, number>();
  for (const id of run.caseIds) {
    const category = codingEvalTasks.find(task => task.id === id)?.category;
    if (category) counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return counts;
}

/** Aggregate validated per-case outcomes by category without storing or exposing raw responses. */
export function summarizeEvaluationByCategory(run: EvalRun): readonly EvaluationModelCategorySummary[] {
  const selected = selectedCategoryCounts(run);
  return run.models.map(model => {
    const grouped = new Map<CodingTaskCategory, CodingEvalResult[]>();
    for (const result of model.report.results) {
      if (!categories.includes(result.category)) continue;
      const list = grouped.get(result.category) ?? [];
      list.push(result);
      grouped.set(result.category, list);
    }
    return {
      label: model.label,
      categories: [...selected.entries()]
        .filter(([, total]) => total > 0)
        .map(([category, total]) => {
          const rows = grouped.get(category) ?? [];
          let passed = 0;
          let firstPass = 0;
          let failed = 0;
          let unjudged = 0;
          for (const row of rows) {
            const state = outcome(row);
            if (state === "unjudged") unjudged += 1;
            else if (state === "passed") {
              passed += 1;
              if (row.attempts === 1) firstPass += 1;
            } else failed += 1;
          }
          return {
            category, total, recorded: rows.length, passed, firstPass, failed, unjudged,
            regressions: rows.reduce((sum, row) => sum + row.regressions, 0),
            attempts: rows.reduce((sum, row) => sum + row.attempts, 0),
            durationMs: rows.reduce((sum, row) => sum + row.durationMs, 0),
            totalTokens: rows.reduce((sum, row) => sum + row.totalTokens, 0),
            unknownUsage: rows.reduce((sum, row) => sum + row.unknownUsage, 0),
          };
        }),
    };
  });
}

export function formatCategoryBreakdown(summary: EvaluationModelCategorySummary): string {
  return "Categories: " + summary.categories.map(row => {
    const flags = [
      row.unjudged > 0 ? `${row.unjudged} unjudged` : "",
      row.regressions > 0 ? `${row.regressions} regressions` : "",
    ].filter(Boolean);
    return `${row.category} ${row.passed}/${row.total}${flags.length ? ` (${flags.join(", ")})` : ""}`;
  }).join(" · ");
}

/** Compare two same-condition runs by provider/model and category without changing score rules. */
export function compareEvaluationCategories(
  base: EvalRun,
  candidate: EvalRun
): readonly EvaluationModelCategoryComparison[] | undefined {
  if (base.caseIds.length !== candidate.caseIds.length
    || base.caseIds.some((id, index) => candidate.caseIds[index] !== id)) return undefined;
  const totals = selectedCategoryCounts(candidate);
  const comparisons: EvaluationModelCategoryComparison[] = [];
  for (const model of candidate.models) {
    const oldModel = base.models.find(item => item.label === model.label);
    if (!oldModel) return undefined;
    const counters = new Map<CodingTaskCategory, {
      readonly category: CodingTaskCategory;
      readonly total: number;
      improved: number;
      regressed: number;
      unchanged: number;
      unjudged: number;
    }>();
    for (const [category, total] of totals) {
      counters.set(category, { category, total, improved: 0, regressed: 0, unchanged: 0, unjudged: 0 });
    }
    for (const [index, result] of model.report.results.entries()) {
      const before = oldModel.report.results[index];
      if (!before || before.id !== result.id) return undefined;
      const counter = counters.get(result.category);
      if (!counter) continue;
      const previousOutcome = outcome(before);
      const nextOutcome = outcome(result);
      if (previousOutcome === "unjudged" || nextOutcome === "unjudged") counter.unjudged += 1;
      else if (previousOutcome === nextOutcome) counter.unchanged += 1;
      else if (nextOutcome === "passed") counter.improved += 1;
      else counter.regressed += 1;
    }
    comparisons.push({
      label: model.label,
      categories: [...counters.values()].filter(row => row.total > 0),
    });
  }
  return comparisons;
}

export function compareEvaluationCategoryLines(
  comparisons: readonly EvaluationModelCategoryComparison[]
): readonly string[] {
  return comparisons.flatMap(model => model.categories.map(row =>
    `${model.label} · ${row.category}: ${row.improved} improved · ${row.regressed} regressed · ${row.unchanged} unchanged · ${row.unjudged} unjudged`
  ));
}
