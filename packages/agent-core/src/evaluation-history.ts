import { homedir } from "node:os";
import { join } from "node:path";
import type { CodingTaskCategory, EvaluationMatch, EvaluationReader, ModelSpeedMode } from "@dev-agent/model";
import { ProjectRunStore } from "./project-run-store.js";

// Only public case identifiers and outcome metadata are shared with the CLI. The runner and answers stay in Desktop.
export const codingEvalTasks = [
  { id: "merge-ranges", category: "bugfix" },
  { id: "cart-total", category: "bugfix" },
  { id: "balanced-brackets", category: "feature" },
  { id: "group-expenses", category: "feature" },
  { id: "dedupe-events", category: "refactor" },
  { id: "sort-releases", category: "refactor" },
] as const satisfies readonly { id: string; category: CodingTaskCategory }[];

export const codingEvalLimits = {
  standard: { maxOutputTokens: 1536, timeoutMs: 90_000, maxTimeoutMs: 120_000 },
  extended: { maxOutputTokens: 4096, timeoutMs: 300_000, maxTimeoutMs: 300_000 },
} as const;

export type CodingEvalFailure =
  | "incorrect" | "regression" | "invalid-response" | "runtime-error" | "execution-timeout"
  | "provider-timeout" | "provider-error" | "cancelled" | "sandbox-unavailable" | "output-limit";

interface Metrics {
  readonly attempts: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly unknownUsage: number;
  readonly durationMs: number;
  readonly regressions: number;
}

export interface CodingEvalResult extends Metrics {
  readonly id: string;
  readonly category: CodingTaskCategory;
  readonly status: "passed" | "failed" | "cancelled";
  readonly passedChecks: number;
  readonly totalChecks: number;
  readonly reason?: CodingEvalFailure;
  /** A later attempt did not yield an answer to judge. The last actual grade is retained. */
  readonly retryFailure?: CodingEvalFailure;
}

export interface CodingEvalReport extends Metrics {
  readonly status: "running" | "completed" | "cancelled";
  readonly total: number;
  readonly completed: number;
  readonly passed: number;
  readonly firstPass: number;
  readonly successRate: number;
  readonly firstPassRate: number;
  readonly results: readonly CodingEvalResult[];
}

/** Rebuild aggregates from validated result metadata without propagating extra fields. */
export function summarizeCodingEval(
  results: readonly CodingEvalResult[], total: number, status: CodingEvalReport["status"], durationMs: number,
): CodingEvalReport {
  const passed = results.filter(r => r.status === "passed").length;
  const firstPass = results.filter(r => r.status === "passed" && r.attempts === 1).length;
  const sum = (key: keyof Metrics) => results.reduce((n, item) => n + item[key], 0);
  return {
    status, total, completed: results.filter(r => r.status !== "cancelled").length,
    passed, firstPass, successRate: total ? passed / total : 0, firstPassRate: total ? firstPass / total : 0,
    regressions: sum("regressions"), attempts: sum("attempts"), promptTokens: sum("promptTokens"),
    completionTokens: sum("completionTokens"), totalTokens: sum("totalTokens"), unknownUsage: sum("unknownUsage"),
    durationMs,
    results: results.map(r => ({
      id: r.id, category: r.category, status: r.status, passedChecks: r.passedChecks, totalChecks: r.totalChecks,
      attempts: r.attempts, regressions: r.regressions, promptTokens: r.promptTokens, completionTokens: r.completionTokens,
      totalTokens: r.totalTokens, unknownUsage: r.unknownUsage, durationMs: r.durationMs,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.retryFailure ? { retryFailure: r.retryFailure } : {}),
    })),
  };
}

export function validEvalModelLabel(value: unknown): value is string {
  return typeof value === "string" && value.length <= 120 && /^[a-z0-9][a-z0-9_.:/-]*$/iu.test(value)
    && !value.includes("//") && !value.includes("..")
    && !/(?:^|\/)(?:Users|home|root|private|tmp|etc|var|opt|usr|workspace)(?:\/|$)/iu.test(value)
    && !/[a-z]:[\\/]/iu.test(value)
    && !/\b(?:github_pat|gh[pousr]|sk|pk|xox[baprs])[-_][A-Za-z0-9_-]{12,}/iu.test(value)
    && !/(?:api[_-]?key|access[_-]?token|authorization|cookie|password|passphrase|secret|token):/iu.test(value);
}

const RUN_ID = /^eval-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const statuses = ["running", "completed", "cancelled", "failed", "interrupted"] as const;
const unjudgedReasons = ["provider-timeout", "provider-error", "sandbox-unavailable", "output-limit"] as const;
const failures: readonly CodingEvalFailure[] = [
  "incorrect", "regression", "invalid-response", "runtime-error", "execution-timeout", "cancelled", ...unjudgedReasons,
];

type EvalStatus = typeof statuses[number];
type ModelReport = Omit<CodingEvalReport, "status"> & { status: EvalStatus | "queued"; costUsd: number | null; unjudged: number; bugfixRate: number | null };
interface ModelRun { id: string; label: string; report: ModelReport }

export interface EvalRun {
  suite: "js-functions-v1";
  runId: string;
  repeatOf?: string;
  status: EvalStatus;
  startedAt: string;
  updatedAt: string;
  durationMs: number;
  caseIds: readonly string[];
  maxAttempts: number;
  effort: ModelSpeedMode;
  timeoutMs: number;
  maxOutputTokens: number;
  models: ModelRun[];
}

export function validEvaluationEffort(value: unknown): value is ModelSpeedMode {
  return value === "fast" || value === "balanced" || value === "deep";
}

export function isUnjudgedEval(item: { readonly reason?: CodingEvalFailure }): boolean {
  return unjudgedReasons.some(value => value === item.reason);
}

export function codingEvalMetrics(report: CodingEvalReport, cost: number | null) {
  const fixes = report.results.filter(row => row.category === "bugfix");
  const bugfixRate = report.status === "completed" && fixes.some(row => !isUnjudgedEval(row))
    ? fixes.filter(row => row.status === "passed").length / fixes.length : null;
  const unjudged = report.results.filter(isUnjudgedEval).length;
  return { bugfixRate, unjudged, costUsd: !report.attempts || report.unknownUsage ? null : cost };
}

function integer(value: unknown, max = 2_000_000_000): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

export function validEvalCases(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= codingEvalTasks.length
    && new Set(ids).size === ids.length && ids.every(id => codingEvalTasks.some(task => id === task.id));
}

function readResult(entry: unknown, expected: string, maxAttempts: number, outputLimit: number): CodingEvalResult | undefined {
  const task = codingEvalTasks.find(c => c.id === expected);
  if (!task || !object(entry) || entry.id !== task.id || entry.category !== task.category) return;
  const { status, reason, passedChecks, totalChecks, attempts, durationMs, regressions,
    promptTokens, completionTokens, totalTokens, unknownUsage } = entry;
  if ((status !== "passed" && status !== "failed" && status !== "cancelled")
    || !integer(attempts, maxAttempts) || (!attempts && status !== "cancelled")
    || totalChecks !== 6 || !integer(passedChecks, totalChecks) || !integer(regressions, 3)
    || !integer(durationMs, 3_600_000) || !integer(unknownUsage, attempts)
    || !integer(promptTokens) || !integer(completionTokens) || !integer(totalTokens)
    || totalTokens < promptTokens + completionTokens) return;
  if (status === "passed" ? (reason !== undefined || passedChecks !== totalChecks || regressions !== 0)
    : !failures.some(r => r === reason) || (status === "cancelled") !== (reason === "cancelled") || passedChecks === totalChecks) return;
  const retryFailure = entry.retryFailure;
  if (retryFailure !== undefined && (status !== "failed" || attempts < 2
    || !unjudgedReasons.some(value => value === retryFailure))) return;
  // Old v1 reports only store summed token counts. A single attempt has an unambiguous receipt.
  const resultReason = reason === "invalid-response" && attempts === 1 && !unknownUsage
    && completionTokens >= outputLimit ? "output-limit" : reason;
  return { id: task.id, category: task.category, status, passedChecks, totalChecks, attempts, durationMs,
    ...(typeof retryFailure === "string" ? { retryFailure: retryFailure as CodingEvalFailure } : {}),
    regressions, promptTokens, completionTokens, totalTokens, unknownUsage,
    ...(resultReason === undefined ? {} : { reason: resultReason as CodingEvalFailure }) };
}

/** Only accepted case metadata reaches the view and export. Recompute scores from the individual outcomes. */
function decode(raw: unknown, id: string): EvalRun | undefined {
  if (!object(raw) || raw.suite !== "js-functions-v1" || raw.runId !== id || !RUN_ID.test(id)
    || !timestamp(raw.startedAt) || !timestamp(raw.updatedAt) || raw.updatedAt < raw.startedAt
    || !validEvalCases(raw.caseIds) || !integer(raw.durationMs) || !integer(raw.maxAttempts, 3) || !raw.maxAttempts
    || !Array.isArray(raw.models) || !raw.models.length || raw.models.length > 2) return;
  const limits = raw.maxOutputTokens === codingEvalLimits.extended.maxOutputTokens
    ? codingEvalLimits.extended : codingEvalLimits.standard;
  if ((raw.maxOutputTokens !== undefined && raw.maxOutputTokens !== limits.maxOutputTokens)
    || !integer(raw.timeoutMs, limits.maxTimeoutMs) || !raw.timeoutMs) return;
  const effort = raw.effort === undefined ? "balanced" : raw.effort;
  const repeatOf = raw.repeatOf;
  if (repeatOf !== undefined && (typeof repeatOf !== "string" || !RUN_ID.test(repeatOf) || repeatOf === id)) return;
  if (!validEvaluationEffort(effort)) return;
  const status = statuses.find(s => s === raw.status);
  if (!status) return;
  const stale = status === "running" && Math.abs(Date.now() - Date.parse(raw.updatedAt)) > 120_000;
  const models: ModelRun[] = [];
  for (const m of raw.models) {
    if (!object(m) || !validEvalModelLabel(m.id) || !validEvalModelLabel(m.label) || !object(m.report)
      || models.some(item => item.id === m.id || item.label === m.label)) return;
    const { results, durationMs, costUsd, status: stage } = m.report;
    if (!Array.isArray(results) || results.length > raw.caseIds.length || !integer(durationMs)
      || !(costUsd === null || (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 && costUsd <= Number.MAX_SAFE_INTEGER))
      || (stage !== "queued" && !statuses.some(value => value === stage))) return;
    const rows: CodingEvalResult[] = [];
    for (const [i, entry] of results.entries()) {
      const result = readResult(entry, raw.caseIds[i]!, raw.maxAttempts, limits.maxOutputTokens);
      if (!result) return;
      rows.push(result);
    }
    if ((stage === "completed" && (rows.length !== raw.caseIds.length || rows.some(r => r.status === "cancelled")))
      || (stage === "queued" && rows.length) || (status === "completed" && stage !== "completed")
      || (status !== "running" && (stage === "queued" || stage === "running"))) return;
    const report = summarizeCodingEval(rows, raw.caseIds.length, stage === "completed" ? "completed" : "running", durationMs);
    models.push({ id: m.id, label: m.label, report: {
      ...report, ...codingEvalMetrics(report, costUsd),
      status: stale && (stage === "queued" || stage === "running") ? "interrupted" : stage as ModelReport["status"],
    } });
  }
  return {
    suite: raw.suite, runId: id, ...(repeatOf ? { repeatOf } : {}), effort,
    status: stale ? "interrupted" : status, startedAt: raw.startedAt,
    updatedAt: raw.updatedAt, durationMs: raw.durationMs, maxAttempts: raw.maxAttempts,
    caseIds: raw.caseIds, timeoutMs: raw.timeoutMs, maxOutputTokens: limits.maxOutputTokens, models,
  };
}

export function evaluationHistory(projectRoot: string) {
  return new ProjectRunStore<EvalRun>({
    projectRoot, directory: join(homedir(), ".dev-agent", "coding-evals"), pattern: RUN_ID, decode,
  });
}

const MAX_EVIDENCE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Read on demand so a new report is usable without restarting an existing conversation. */
export function projectEvaluationReader(projectRoot: string): EvaluationReader {
  const history = evaluationHistory(projectRoot);
  return async (category, tier) => {
    const runs = await history.list();
    const now = Date.now();
    const total = codingEvalTasks.filter(task => task.category === category).length;
    const matches: EvaluationMatch[] = [];
    for (const run of runs) {
      const age = now - Date.parse(run.updatedAt);
      if (run.status !== "completed" || run.effort !== tier || age < 0 || age > MAX_EVIDENCE_AGE_MS
        || run.models.length !== 2 || total < 2) continue;
      let outputLimited = false;
      const [left, right] = run.models.map(model => {
        const results = model.report.results.filter(result => result.category === category);
        if (results.length !== total) return;
        if (results.some(row => row.reason === "output-limit" || row.retryFailure === "output-limit")) outputLimited = true;
        const passed = results.some(r => isUnjudgedEval(r) || r.retryFailure)
          ? null : results.filter(r => r.status === "passed").length;
        return { label: model.label, passed };
      });
      if (left && right) matches.push({
        runId: run.runId, updatedAt: run.updatedAt, total, left, right, ...(outputLimited ? { outputLimited } : {}),
      });
    }
    return matches;
  };
}
