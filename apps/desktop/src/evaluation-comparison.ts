import { createHash } from "node:crypto";
import { codingEvalLimits, isUnjudgedEval, type CodingEvalResult, type EvalRun } from "@dev-agent/agent-core";
import { compareEvaluationCategories } from "./evaluation-summary.js";

type Metric = "improved" | "regressed" | "unchanged" | "unjudged";
type Outcome = "passed" | "failed" | "unjudged";
const settings = ["suite", "effort", "maxAttempts", "maxOutputTokens", "timeoutMs"] as const;
type Difference = typeof settings[number] | "caseIds" | "models" | "runId" | "status";

function outcome(result: CodingEvalResult): Outcome {
  return isUnjudgedEval(result) || result.retryFailure || result.status === "cancelled" ? "unjudged" : result.status;
}

function change(before: Outcome, after: Outcome): Metric {
  if (before === "unjudged" || after === "unjudged") return "unjudged";
  if (before === after) return "unchanged";
  return after === "passed" ? "improved" : "regressed";
}

function differences(base: EvalRun, run: EvalRun): Difference[] {
  const issues: Difference[] = settings.filter(key => base[key] !== run[key]);
  if (base.runId === run.runId) issues.push("runId");
  if (base.status !== "completed" || run.status !== "completed") issues.push("status");
  if (base.caseIds.length !== run.caseIds.length || base.caseIds.some((id, i) => run.caseIds[i] !== id)) issues.push("caseIds");
  if (base.models.length !== run.models.length || base.models.some(m => !run.models.some(other => m.label === other.label))) {
    issues.push("models");
  }
  return issues;
}

/** Both inputs come from the project run store. Its decoder validates each model's complete, ordered case list. */
export function compareCodingRuns(base: EvalRun, run: EvalRun) {
  const reference = { baselineId: base.runId, baselineAt: base.startedAt, runId: run.runId };
  const changed = differences(base, run);
  if (changed.length) return { ...reference, status: "incompatible" as const, differences: changed };
  const summary = { improved: 0, regressed: 0, unchanged: 0, unjudged: 0 };
  const models = run.models.map(({ label, report }) => {
    const old = base.models.find(model => model.label === label)!.report;
    const cases = report.results.map((item, index) => {
      const before = outcome(old.results[index]!);
      const after = outcome(item);
      const result = change(before, after);
      summary[result]++;
      return { id: item.id, category: item.category, before, after, change: result };
    });
    return {
      label, cases, durationDeltaMs: report.durationMs - old.durationMs,
      tokenDelta: report.unknownUsage || old.unknownUsage ? null : report.totalTokens - old.totalTokens,
    };
  });
  const categories = compareEvaluationCategories(base, run);
  return { ...reference, status: "comparable" as const, summary, ...(categories ? { categories } : {}), models };
}

/** A repeat always points to the original selected by the user, even after a different run finishes. */
export function compareToPrevious(run: EvalRun, history: readonly EvalRun[]) {
  if (run.status !== "completed") return;
  const candidates = history.filter(candidate => candidate.runId !== run.runId && candidate.updatedAt <= run.startedAt);
  const base = run.repeatOf
    ? candidates.find(candidate => candidate.runId === run.repeatOf)
    : candidates.filter(candidate => !differences(candidate, run).length)
      .sort((first, second) => second.updatedAt.localeCompare(first.updatedAt))[0];
  return base && compareCodingRuns(base, run);
}

/** Resolve the current, allowed model IDs using the concrete identities in a validated local report. */
export function prepareRepeat(run: EvalRun, catalog: readonly { id: string; label: string }[]) {
  if (run.status !== "completed") return;
  const modelIds: string[] = [];
  for (const { label } of run.models) {
    const choice = catalog.find(model => model.label === label);
    if (!choice) return;
    modelIds.push(choice.id);
  }
  const plan = {
    repeatOf: run.runId, modelIds, labels: run.models.map(m => m.label), caseIds: [...run.caseIds],
    effort: run.effort, maxAttempts: run.maxAttempts, timeoutMs: run.timeoutMs, maxOutputTokens: run.maxOutputTokens,
    extendedOutput: run.maxOutputTokens === codingEvalLimits.extended.maxOutputTokens,
    maxCalls: run.caseIds.length * run.models.length * run.maxAttempts,
  };
  // Bind confirmation to the settings and source results that were on screen. No raw provider config enters the plan.
  const revision = createHash("sha256").update(JSON.stringify([plan, run.updatedAt, run.models.map(m => m.report.results)])).digest("hex");
  return { ...plan, revision };
}
