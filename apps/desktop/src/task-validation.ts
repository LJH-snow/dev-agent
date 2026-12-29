import { randomUUID } from "node:crypto";

import type {
  ValidationCheckResult,
  ValidationPlan,
  ValidationResult,
  ValidationStatus,
} from "@dev-agent/agent-core";
import {
  baselineWorkspace, compareBaseline, inWorkspace, planKey, recordBaseline, validBaselinePaths,
  type BaselineComparison, type BaselineSummary, type CheckDelta, type TaskBaseline,
} from "./task-baseline.js";

const maxFailureSummaryBytes = 8 * 1024;
const maxReasonBytes = 768;
const maxChecks = 256;
const retainedRunLifetimeMs = 60 * 60 * 1000;
const sensitiveKeyPattern = /((?:["']?(?:api[-_ ]?key|access[-_ ]?token|authorization|cookie|password|passphrase|secret|token|private[-_ ]?key)["']?\s*[:=]\s*)(["']))[^"'\\]*(?:\\.[^"'\\]*)*\2/gi;
const sensitiveUnquotedPattern = /((?:["']?(?:api[-_ ]?key|access[-_ ]?token|authorization|cookie|password|passphrase|secret|token|private[-_ ]?key)["']?\s*[:=]\s*))(?!["'])([^"'\s,}\]]+)/gi;
const bearerPattern = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const tokenShapePattern = /\b(?:sk|pk|gh[pousr]|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/gi;

export type TaskValidationState = "idle" | "running" | ValidationStatus;
export type TaskValidationCheckState = "pending" | ValidationStatus;
export type TaskValidationPolicy = "fast" | "default" | "strict" | "unknown";
export type TaskValidationMode = "all" | "failed" | "baseline";

export interface TaskValidationCheckSnapshot {
  readonly baseline?: CheckDelta;
  readonly newTestFailures?: number;
  readonly id: string;
  readonly label: string;
  readonly state: TaskValidationCheckState;
  readonly durationMs: number;
  readonly exitCode?: number;
  readonly reason?: string;
}

/**
 * Metadata-only task validation state. Commands, cwd values, and raw output
 * are intentionally not part of this public projection.
 */
export interface TaskValidationSnapshot {
  readonly baseline?: BaselineSummary;
  readonly sessionId: string;
  readonly state: TaskValidationState;
  readonly policy: TaskValidationPolicy;
  readonly mode: TaskValidationMode;
  readonly runId?: string;
  readonly validationId?: string;
  readonly changedFiles: number;
  readonly summary: string;
  readonly checks: readonly TaskValidationCheckSnapshot[];
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  readonly cancelRequested?: boolean;
  readonly failureSummary?: string;
}

export interface TaskValidationSession {
  prepareTaskValidation(
    changedPaths: readonly string[],
    options?: { readonly validationId?: string },
  ): Promise<ValidationPlan> | ValidationPlan;
  runTaskValidation(
    plan: ValidationPlan,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ValidationResult>;
}

export class TaskValidationError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "TaskValidationError";
  }
}

interface TaskValidationRun {
  readonly sessionId: string;
  readonly runId: string;
  readonly controller: AbortController;
  readonly changedFiles: number;
  readonly policy: TaskValidationPolicy;
  readonly mode: TaskValidationMode;
  readonly startedAt: string;
  readonly planReady: Promise<void>;
  snapshot: TaskValidationSnapshot;
  finished: boolean;
  cancelRequested: boolean;
  discard?: boolean;
}

function boundedText(value: unknown, maxBytes: number): string {
  const text = String(value ?? "")
    .replace(/\0/g, "�")
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  if (maxBytes <= 0) return "";
  const suffix = "…";
  const contentBudget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let output = "";
  for (const character of text) {
    const candidate = output + character;
    if (Buffer.byteLength(candidate, "utf8") > contentBudget) break;
    output = candidate;
  }
  return `${output}${suffix}`;
}

function redactSensitiveText(value: string): string {
  return value
    .replace(sensitiveKeyPattern, "$1$2[redacted]$2")
    .replace(sensitiveUnquotedPattern, "$1[redacted]")
    .replace(bearerPattern, "Bearer [redacted]")
    .replace(tokenShapePattern, "[redacted-token]");
}

function safeReason(value: unknown): string | undefined {
  const text = boundedText(redactSensitiveText(String(value ?? "")), maxReasonBytes);
  return text === "" ? undefined : text;
}

function safePolicy(value: unknown): TaskValidationPolicy {
  return value === "fast" || value === "default" || value === "strict" ? value : "unknown";
}

function safeMode(value: unknown): TaskValidationMode {
  return value === "failed" || value === "baseline" ? value : "all";
}

function safeSessionId(value: string): string {
  return boundedText(value, 96) || "unknown";
}

function pendingChecks(plan: ValidationPlan): TaskValidationCheckSnapshot[] {
  return plan.checks.slice(0, maxChecks).map((check) => ({
    id: boundedText(check.id, 128),
    label: boundedText(check.label, 256),
    state: "pending",
    durationMs: 0,
  }));
}

function projectCheck(check: ValidationCheckResult): TaskValidationCheckSnapshot {
  return {
    id: boundedText(check.id, 128),
    label: boundedText(check.label, 256),
    state: check.status,
    durationMs: Number.isFinite(check.durationMs) && check.durationMs >= 0 ? Math.floor(check.durationMs) : 0,
    ...(Number.isSafeInteger(check.exitCode) ? { exitCode: check.exitCode } : {}),
    ...(safeReason(check.reason ?? check.error) === undefined
      ? {}
      : { reason: safeReason(check.reason ?? check.error) }),
  };
}

function failureSummary(result: ValidationResult, comparison?: BaselineComparison): string | undefined {
  const lines = result.checks
    .slice(0, maxChecks)
    .map((check, i) => {
      const row = comparison?.rows?.[i];
      return { check, row, priority: row?.baseline === "added" || !!row?.newTestFailures };
    })
    .filter(({ check }) => check.status === "failed" || check.status === "blocked")
    .sort((a, b) => Number(b.priority) - Number(a.priority))
    .map(({ check, row, priority }) => {
      const reason = safeReason(check.reason ?? check.error) ?? "check did not pass";
      const prefix = priority ? "[new failure] " : row?.baseline === "existing" ? "[previously failing check] " : "";
      return `- ${prefix}${boundedText(check.label, 256)}: ${reason}`;
    });
  if (lines.length === 0 && result.status === "blocked") {
    const reason = safeReason(result.reason) ?? "validation was blocked";
    lines.push(`- ${reason}`);
  }
  if (lines.length === 0) return undefined;
  return boundedText(lines.join("\n"), maxFailureSummaryBytes);
}

function completedSnapshot(
  snapshot: TaskValidationSnapshot,
  result: ValidationResult,
  comparison?: BaselineComparison,
): TaskValidationSnapshot {
  const finishedAt = new Date().toISOString();
  const failure = failureSummary(result, comparison);
  return {
    ...snapshot,
    state: snapshot.cancelRequested ? "blocked" : result.status,
    summary: boundedText(result.summary, 512),
    checks: result.checks.slice(0, maxChecks).map((check, i) => ({
      ...projectCheck(check), ...comparison?.rows?.[i],
    })),
    finishedAt,
    durationMs: Number.isFinite(result.durationMs) && result.durationMs >= 0
      ? Math.floor(result.durationMs)
      : Math.max(0, Date.parse(finishedAt) - Date.parse(snapshot.startedAt ?? finishedAt)),
    ...(comparison ? { baseline: comparison.summary } : {}),
    ...(failure ? { failureSummary: failure } : {}),
  };
}

function idleSnapshot(sessionId: string, policy: TaskValidationPolicy): TaskValidationSnapshot {
  return {
    sessionId: safeSessionId(sessionId),
    state: "idle",
    policy: safePolicy(policy),
    mode: "all",
    changedFiles: 0,
    summary: "No task validation has run.",
    checks: [],
  };
}

/** Replacing or clearing a run must immediately release old case fingerprints and timers. */
class RecentTaskState<T> {
  private readonly entries = new Map<string, { value: T; timer: NodeJS.Timeout }>();

  get(sessionId: string): T | undefined {
    return this.entries.get(sessionId)?.value;
  }

  set(sessionId: string, value: T): void {
    this.delete(sessionId);
    const timer = setTimeout(() => this.entries.delete(sessionId), retainedRunLifetimeMs);
    timer.unref();
    this.entries.set(sessionId, { value, timer });
  }

  delete(sessionId: string): void {
    clearTimeout(this.entries.get(sessionId)?.timer);
    this.entries.delete(sessionId);
  }

  clear(): void {
    for (const id of this.entries.keys()) this.delete(id);
  }
}

export class DesktopTaskValidationManager {
  private readonly active = new Map<string, TaskValidationRun>();
  private readonly retained = new RecentTaskState<TaskValidationSnapshot>();
  private readonly baselines = new RecentTaskState<TaskBaseline>();

  get(sessionId: string, policy: TaskValidationPolicy = "unknown"): TaskValidationSnapshot {
    const active = this.active.get(sessionId);
    if (active) return active.snapshot;
    return this.retained.get(sessionId) ?? idleSnapshot(sessionId, policy);
  }

  hasRunning(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  runningSessionIds(): ReadonlySet<string> {
    return new Set(this.active.keys());
  }

  clear(sessionId: string): void {
    this.baselines.delete(sessionId);
    this.retained.delete(sessionId);
    const run = this.active.get(sessionId);
    if (run) {
      run.discard = true;
      this.cancel(sessionId);
    }
  }

  discardBaseline(sessionId: string): void {
    this.baselines.delete(sessionId);
    if (this.get(sessionId).mode === "baseline") this.clear(sessionId);
  }

  /** Reuse the reviewed apply's own validation, without running a second set of checks. */
  async compareApplied(
    sessionId: string,
    result: ValidationResult,
    policy: TaskValidationPolicy,
    workspace: string,
    changedPaths: readonly string[],
  ): Promise<TaskValidationSnapshot | undefined> {
    const baseline = this.baselines.get(sessionId);
    if (this.active.has(sessionId)) return undefined;
    const previous = this.retained.get(sessionId);
    const current = baseline ? await baselineWorkspace(workspace, changedPaths) : undefined;
    if (this.baselines.get(sessionId) !== baseline || this.active.has(sessionId)
      || this.retained.get(sessionId) !== previous) return undefined;
    const comparison = baseline
      ? compareBaseline(baseline, current?.key, planKey(policy, changedPaths, result.checks), result)
      : undefined;
    const snapshot = completedSnapshot({
      ...idleSnapshot(sessionId, policy), runId: randomUUID(), changedFiles: changedPaths.length,
      validationId: boundedText(result.validationId, 160),
    }, result, comparison);
    this.retained.set(sessionId, snapshot);
    return snapshot;
  }

  async start(
    sessionId: string,
    session: TaskValidationSession,
    changedFiles: number,
    changedPaths: readonly string[],
    policy: TaskValidationPolicy = "unknown",
    mode: TaskValidationMode = "all",
    workspace?: string,
  ): Promise<TaskValidationSnapshot> {
    const selectedMode = safeMode(mode);
    if (this.active.has(sessionId)) {
      throw new TaskValidationError(
        "A task validation is already running in this session.",
        409,
        "task-validation-running",
      );
    }
    if (changedFiles < 0 || !Number.isSafeInteger(changedFiles)) {
      throw new TaskValidationError("The changed-file count is invalid.", 400, "task-validation-invalid-files");
    }
    if (changedPaths.length > maxChecks * 2) {
      throw new TaskValidationError("The changed-file list is too large to validate.", 413, "task-validation-too-many-files");
    }
    const previous = this.retained.get(sessionId);
    if (selectedMode === "baseline") {
      if (!validBaselinePaths(changedPaths)) {
        throw new TaskValidationError("A baseline needs safe, distinct planned paths.", 400, "task-baseline-invalid-paths");
      }
      if (changedFiles !== 0) {
        throw new TaskValidationError("Capture a baseline before editing this task.", 409, "task-baseline-dirty");
      }
      this.baselines.delete(sessionId);
    }
    if (selectedMode === "failed" && !hasFailedChecks(previous)) {
      throw new TaskValidationError(
        "There are no failed or blocked checks to rerun.",
        409,
        "task-validation-no-failed-checks",
      );
    }

    const runId = randomUUID();
    const controller = new AbortController();
    const startedAt = new Date().toISOString();
    let resolvePlan!: () => void;
    const planReady = new Promise<void>((resolve) => { resolvePlan = resolve; });
    const run: TaskValidationRun = {
      sessionId,
      runId,
      controller,
      changedFiles,
      policy: safePolicy(policy),
      mode: selectedMode,
      startedAt,
      planReady,
      snapshot: {
        sessionId: safeSessionId(sessionId),
        state: "running",
        policy: safePolicy(policy),
        mode: selectedMode,
        runId,
        changedFiles,
        summary: "Preparing task validation…",
        checks: [],
        startedAt,
      },
      finished: false,
      cancelRequested: false,
    };
    this.active.set(sessionId, run);

    try {
      const validationId = `task-validation:${runId}`;
      const binding = selectedMode === "baseline" || this.baselines.get(sessionId)
        ? await baselineWorkspace(workspace) : undefined;
      if (selectedMode === "baseline") {
        if (!binding) throw new TaskValidationError("Cannot verify this task workspace.", 409, "task-baseline-invalid-workspace");
        if (!binding.clean) throw new TaskValidationError("Capture a baseline before editing this task.", 409, "task-baseline-dirty");
      }
      const preparedPlan = await session.prepareTaskValidation(changedPaths, { validationId });
      if (this.active.get(sessionId) !== run) {
        throw new TaskValidationError("Task validation was superseded.", 409, "task-validation-superseded");
      }
      const plan = selectPlan(preparedPlan, selectedMode, previous);
      if (selectedMode === "baseline" && (plan.status !== "ready" || preparedPlan.checks.length > maxChecks
        || !planKey(policy, changedPaths, plan.checks) || !workspace || !await inWorkspace(workspace, plan.checks))) {
        throw new TaskValidationError("No comparable checks for this task.", 409, "task-baseline-invalid-plan");
      }
      run.snapshot = {
        ...run.snapshot,
        validationId: boundedText(plan.validationId, 160),
        summary: boundedText(plan.summary, 512),
        checks: pendingChecks(plan),
      };
      resolvePlan();
      void this.execute(run, session, plan, workspace, binding?.key, changedPaths);
      return run.snapshot;
    } catch (error) {
      resolvePlan();
      const message = error instanceof TaskValidationError
        ? error.message
        : "Task validation could not be prepared.";
      run.finished = true;
      run.snapshot = {
        ...run.snapshot,
        state: "blocked",
        summary: "Task validation is blocked.",
        finishedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.parse(new Date().toISOString()) - Date.parse(run.startedAt)),
        failureSummary: boundedText(`- ${safeReason(message) ?? "validation could not be prepared"}`, maxFailureSummaryBytes),
      };
      this.active.delete(sessionId);
      if (!run.discard) this.retained.set(sessionId, run.snapshot);
      if (error instanceof TaskValidationError) throw error;
      return run.snapshot;
    }
  }

  cancel(sessionId: string, policy: TaskValidationPolicy = "unknown"): TaskValidationSnapshot {
    const run = this.active.get(sessionId);
    if (!run) return this.get(sessionId, policy);
    run.cancelRequested = true;
    run.controller.abort();
    run.snapshot = {
      ...run.snapshot,
      cancelRequested: true,
      summary: "Cancellation requested…",
    };
    return run.snapshot;
  }

  async stopSession(sessionId: string): Promise<boolean> {
    const run = this.active.get(sessionId);
    if (!run) return true;
    this.cancel(sessionId);
    await run.planReady;
    while (!run.finished) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    return !this.hasRunning(sessionId);
  }

  closeAll(): void {
    for (const sessionId of this.active.keys()) this.clear(sessionId);
    this.retained.clear();
    this.baselines.clear();
  }

  private async comparison(
    run: TaskValidationRun,
    plan: ValidationPlan,
    result: ValidationResult,
    workspace: string | undefined,
    workspaceKey: string | undefined,
    paths: readonly string[],
  ): Promise<BaselineComparison | undefined> {
    const before = this.baselines.get(run.sessionId);
    if (run.mode !== "baseline" && !before) return undefined;
    if (run.mode === "failed") return { summary: { status: "inconclusive", reason: "partial-run" } };
    const current = await baselineWorkspace(workspace, before ? paths : undefined);
    if (run.cancelRequested) return { summary: { status: "inconclusive", reason: "cancelled" } };
    if (!current || workspaceKey !== current.key || (run.mode === "baseline" && !current.clean)) {
      return { summary: { status: "inconclusive", reason: "workspace-changed" } };
    }
    const key = planKey(run.policy, paths, result.checks);
    if (!key || key !== planKey(run.policy, paths, plan.checks)
      || plan.validationId !== result.validationId || plan.changeSetId !== result.changeSetId) {
      return { summary: { status: "inconclusive", reason: "incomplete" } };
    }
    if (before) {
      if (this.baselines.get(run.sessionId) !== before) return { summary: { status: "inconclusive", reason: "incomplete" } };
      return compareBaseline(before, current.key, key, result);
    }
    const baseline = recordBaseline(current.key, key, result);
    if (!baseline) return { summary: { status: "inconclusive", reason: "incomplete" } };
    this.baselines.set(run.sessionId, baseline);
    return { summary: { status: "captured", capturedAt: baseline.capturedAt } };
  }

  private async execute(
    run: TaskValidationRun,
    session: TaskValidationSession,
    plan: ValidationPlan,
    workspace: string | undefined,
    workspaceKey: string | undefined,
    paths: readonly string[],
  ): Promise<void> {
    try {
      const result = await session.runTaskValidation(plan, { signal: run.controller.signal });
      const comparison = await this.comparison(run, plan, result, workspace, workspaceKey, paths);
      run.snapshot = completedSnapshot(run.snapshot, result, comparison);
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const reason = error instanceof Error ? error.message : String(error);
      run.snapshot = {
        ...run.snapshot,
        state: run.cancelRequested ? "blocked" : "failed",
        summary: run.cancelRequested ? "Task validation was cancelled." : "Task validation failed to complete.",
        finishedAt,
        durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(run.startedAt)),
        failureSummary: boundedText(`- ${safeReason(reason) ?? "validation failed to complete"}`, maxFailureSummaryBytes),
        ...(run.cancelRequested ? { cancelRequested: true } : {}),
      };
    } finally {
      run.finished = true;
      this.active.delete(run.sessionId);
      if (!run.discard) this.retained.set(run.sessionId, run.snapshot);
    }
  }
}

function hasFailedChecks(snapshot: TaskValidationSnapshot | undefined): boolean {
  return snapshot?.checks.some((check) => check.state === "failed" || check.state === "blocked") === true;
}

function selectPlan(
  plan: ValidationPlan,
  mode: TaskValidationMode,
  previous: TaskValidationSnapshot | undefined,
): ValidationPlan {
  const boundedChecks = plan.checks.slice(0, maxChecks);
  const boundedPlan = boundedChecks.length === plan.checks.length
    ? plan
    : { ...plan, checks: boundedChecks };
  if (mode !== "failed" || boundedPlan.status !== "ready") return boundedPlan;

  const failedIds = new Set(
    (previous?.checks ?? [])
      .filter((check) => check.state === "failed" || check.state === "blocked")
      .map((check) => check.id),
  );
  const checks = boundedPlan.checks.filter((check) => failedIds.has(check.id));
  if (checks.length === 0) {
    return {
      ...boundedPlan,
      status: "skipped",
      checks: [],
      summary: "validation is skipped",
      reason: "no previously failed checks remain in the current validation plan",
    };
  }
  return {
    ...boundedPlan,
    checks,
    summary: `${checks.length} failed validation check${checks.length === 1 ? "" : "s"} selected`,
  };
}
