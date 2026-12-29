import { randomUUID } from "node:crypto";
import { ProjectRunStore } from "./project-run-store.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { estimateCost, type PriceTable } from "@dev-agent/model";
import {
  createCollaborationTaskGraph, createCollaborativeExecution, type CollaborationExecutionEvent, type CollaborationExecutionHandle,
  type CollaborationExecutionStatus, type CollaborationMergeResult, type CollaborationTaskResult,
  type CollaborationTaskStatus, type CollaborationValidation, type CollaborativeExecutionOptions,
} from "./collaboration-execution.js";

const MAX_TASKS = 32;
const HEARTBEAT_MS = 15_000;
const STALE_MS = 120_000;
const RUN_ID = /^team-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const roles = ["architect", "coder", "reviewer", "tester", "worker"] as const;
const states = ["queued", "blocked", "running", "retrying", "completed", "failed", "cancelled", "interrupted"] as const;

export interface TeamBoardTask {
  readonly id: string;
  readonly role: typeof roles[number];
  readonly dependsOn: readonly string[];
  readonly status: CollaborationTaskStatus | "interrupted";
  readonly attempts: number;
  readonly durationMs: number;
  readonly provider: string | null;
  readonly model: string | null;
  readonly tokens: number | null;
  readonly costUsd: number | null;
  readonly changedFiles: number;
  readonly conflicts: number;
  readonly validation: CollaborationValidation["status"] | null;
}

export interface TeamBoardRun {
  readonly runId: string;
  readonly source: "cli" | "desktop";
  readonly status: CollaborationExecutionStatus | "interrupted";
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly durationMs: number;
  readonly total: number;
  readonly finished: number;
  readonly completed: number;
  readonly conflicts: number;
  readonly mergeable: boolean;
  readonly merge?: CollaborationMergeResult["status"];
  readonly tokens: number | null;
  readonly costUsd: number | null;
  readonly tasks: readonly TeamBoardTask[];
}

export interface TrackedCollaborationExecutionHandle extends CollaborationExecutionHandle {
  readonly runId: string;
  snapshot(): TeamBoardRun;
  recordMerge(result: CollaborationMergeResult): Promise<void>;
}

function includes<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && values.some(entry => entry === value);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function modelLabel(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/u.test(value)
    && !/(?:gh[pousr]_|github_pat_|sk[-_]|pk[-_]|xox[baprs][-_]|bearer|token|secret|password|api[-_]?key|[a-z0-9]{32,})/iu.test(value)
    ? value : "[redacted]";
}

function terminal(status: TeamBoardTask["status"]): boolean {
  return status !== "running" && status !== "queued" && status !== "retrying";
}

function sum(tasks: readonly TeamBoardTask[], key: "tokens" | "costUsd"): number | null {
  const observed = tasks.filter(task => task.model !== null);
  if (!observed.length || observed.some(task => task[key] === null)) return null;
  const total = observed.reduce((amount, task) => amount + task[key]!, 0);
  return Number.isFinite(total) && total <= Number.MAX_SAFE_INTEGER ? total : null;
}

function summarize(run: Omit<TeamBoardRun, "total" | "finished" | "completed" | "tokens" | "costUsd">): TeamBoardRun {
  const { tasks } = run;
  const completed = tasks.filter(task => task.status === "completed").length;
  return {
    ...run, total: tasks.length, finished: tasks.filter(task => terminal(task.status)).length, completed,
    mergeable: run.mergeable && run.status === "review" && run.merge === undefined && run.conflicts === 0 && completed === tasks.length,
    tokens: sum(tasks, "tokens"), costUsd: sum(tasks, "costUsd"),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

/** Rebuild every field. Stored data can describe progress, never a runnable plan or a merge authorization. */
function decode(raw: unknown, id: string): TeamBoardRun | undefined {
  if (!record(raw) || raw.runId !== id || !RUN_ID.test(id) || !includes(["cli", "desktop"] as const, raw.source)
    || !includes(["running", "review", "cancelled", "failed", "interrupted"] as const, raw.status)
    || !timestamp(raw.startedAt) || !timestamp(raw.updatedAt) || raw.startedAt > raw.updatedAt
    || !Array.isArray(raw.tasks) || !raw.tasks.length || raw.tasks.length > MAX_TASKS) return;
  const age = Date.now() - Date.parse(raw.updatedAt);
  const stale = raw.status === "running" && (age > STALE_MS || age < -STALE_MS);
  const tasks: TeamBoardTask[] = [];
  const aliases = raw.tasks.map((_, index) => "task-" + (index + 1));
  for (const [index, item] of raw.tasks.entries()) {
    if (!record(item) || item.id !== aliases[index] || !includes(states, item.status)
      || !Array.isArray(item.dependsOn) || item.dependsOn.length > MAX_TASKS
      || item.dependsOn.some(dep => dep === item.id || !aliases.includes(dep))) return;
    tasks.push({
      id: aliases[index]!, role: includes(roles, item.role) ? item.role : "worker",
      dependsOn: [...new Set<string>(item.dependsOn)],
      status: stale && !terminal(item.status) ? "interrupted" : item.status,
      attempts: count(item.attempts), durationMs: count(item.durationMs),
      provider: includes(["openai", "anthropic", "gemini", "ollama"], item.provider) ? item.provider : null,
      model: modelLabel(item.model),
      tokens: typeof item.tokens === "number" && count(item.tokens) === item.tokens ? item.tokens : null,
      costUsd: typeof item.costUsd === "number" && Number.isFinite(item.costUsd) && item.costUsd >= 0 ? item.costUsd : null,
      changedFiles: count(item.changedFiles), conflicts: count(item.conflicts),
      validation: includes(["passed", "failed", "blocked", "skipped"] as const, item.validation) ? item.validation : null,
    });
  }
  return summarize({
    runId: id, source: raw.source, status: stale ? "interrupted" : raw.status,
    startedAt: raw.startedAt, updatedAt: raw.updatedAt, durationMs: count(raw.durationMs),
    conflicts: count(raw.conflicts), mergeable: raw.mergeable === true, tasks,
    ...(includes(["merged", "conflict", "failed"] as const, raw.merge) ? { merge: raw.merge } : {}),
  });
}

export class TeamBoardStore extends ProjectRunStore<TeamBoardRun> {
  constructor(options: { readonly projectRoot: string; readonly directory?: string }) {
    super({
      projectRoot: options.projectRoot, directory: options.directory ?? join(homedir(), ".dev-agent", "team-board"),
      pattern: RUN_ID, decode,
    });
  }
}

type Row = { -readonly [K in keyof TeamBoardTask]: TeamBoardTask[K] };
type ModelObservation = Parameters<NonNullable<CollaborativeExecutionOptions["onTaskModel"]>>[0];

interface TrackingOptions {
  readonly store: TeamBoardStore;
  readonly source: TeamBoardRun["source"];
  readonly pricing?: PriceTable;
}

/** A projection, with no references to source tasks, model text, worktrees or review bodies. */
class TeamProjection {
  readonly runId = "team-" + randomUUID();
  private readonly start = Date.now();
  private readonly rows = new Map<string, Row>();
  private readonly began = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  private readonly missing = new Set<string>();
  private readonly unpriced = new Set<string>();
  private status: TeamBoardRun["status"] = "running";
  private mergeable = false;
  private merge?: TeamBoardRun["merge"];
  private conflicts = 0;
  private ended?: number;
  private mergedAt?: number;
  private dirty = false;
  private pending?: Promise<void>;

  constructor(private readonly tracking: TrackingOptions, tasks: CollaborativeExecutionOptions["tasks"]) {
    const ids = new Map(tasks.map((task, index) => [task.id.trim(), "task-" + (index + 1)]));
    for (const task of tasks) {
      const original = task.id.trim();
      this.rows.set(original, {
        id: ids.get(original)!, role: includes(roles, task.role) ? task.role : "worker",
        dependsOn: [...new Set((task.dependsOn ?? []).map(dep => ids.get(dep.trim())!))],
        status: "queued", attempts: 0, durationMs: 0,
        model: null, provider: null, tokens: null, costUsd: null, validation: null, changedFiles: 0, conflicts: 0,
      });
    }
  }

  observe({ taskId, phase, provider, model, usage }: ModelObservation): void {
    const task = this.rows.get(taskId);
    if (!task || this.ended !== undefined) return;
    task.provider = provider;
    task.model = modelLabel(model);
    if (phase === "started") {
      // A retry can follow a provider failure without any usage record.
      if (this.inFlight.has(taskId)) this.missing.add(taskId);
      this.inFlight.add(taskId);
    } else {
      this.inFlight.delete(taskId);
      if (!usage || count(usage.totalTokens) !== usage.totalTokens || count(usage.promptTokens) !== usage.promptTokens
        || count(usage.completionTokens) !== usage.completionTokens) {
        this.missing.add(taskId);
        task.tokens = task.costUsd = null;
      } else if (!this.missing.has(taskId)) {
        const total = Math.max(usage.totalTokens, usage.promptTokens + usage.completionTokens);
        task.tokens = (task.tokens ?? 0) + total;
        const cost = estimateCost(usage, model, this.tracking.pricing);
        if (cost === undefined) {
          this.unpriced.add(taskId);
          task.costUsd = null;
        } else if (!this.unpriced.has(taskId)) task.costUsd = (task.costUsd ?? 0) + cost;
      }
    }
    void this.publish();
  }

  private result(result: CollaborationTaskResult): void {
    const row = this.rows.get(result.id);
    if (!row) return;
    row.status = result.status;
    row.attempts = count(result.attempts);
    row.durationMs = count(result.durationMs);
    row.changedFiles = result.diff?.changedFiles.length ?? 0;
    row.conflicts = result.diff?.conflicts?.length ?? 0;
    row.validation = result.validation?.status ?? null;
  }

  event(event: CollaborationExecutionEvent): void {
    if (this.ended !== undefined) return;
    if (event.type === "review.ready") {
      event.review.tasks.forEach(result => this.result(result));
      this.conflicts = event.review.conflicts.length;
      this.mergeable = event.review.mergeable;
    } else if (event.type === "execution.completed") {
      this.finish(event.status);
    } else if ("taskId" in event) {
      const row = this.rows.get(event.taskId);
      if (!row) return;
      if (event.type === "task.started" || event.type === "task.retrying") {
        row.status = event.type === "task.started" ? "running" : "retrying";
        row.attempts = event.attempt;
        if (!this.began.has(row.id)) this.began.set(row.id, Date.now());
      } else if ("result" in event) {
        this.result(event.result);
      } else if (event.type !== "task.queued") {
        row.status = event.type === "task.blocked" ? "blocked" : "cancelled";
      }
    }
    void this.publish();
  }

  finish(status: CollaborationExecutionStatus): void {
    if (this.ended !== undefined) return;
    this.status = status;
    this.ended = Date.now();
    for (const row of this.rows.values()) {
      if (!terminal(row.status)) row.status = status === "cancelled" ? "cancelled" : "failed";
    }
  }

  recordMerge(result: CollaborationMergeResult): Promise<void> {
    if (this.status !== "review" || this.merge === "merged" || !this.mergeable) return Promise.resolve();
    this.merge = result.status;
    this.mergedAt = Date.now();
    this.conflicts = result.conflicts?.length ?? 0;
    return this.publish();
  }

  snapshot(): TeamBoardRun {
    const now = Date.now();
    const tasks = [...this.rows].map(([id, row]) => ({
      ...row, dependsOn: [...row.dependsOn],
      ...(this.inFlight.has(id) || this.missing.has(id) ? { tokens: null, costUsd: null } : {}),
      durationMs: terminal(row.status) ? row.durationMs : Math.max(0, now - (this.began.get(row.id) ?? now)),
    }));
    return summarize({
      runId: this.runId, source: this.tracking.source, status: this.status,
      startedAt: new Date(this.start).toISOString(), updatedAt: new Date(this.mergedAt ?? this.ended ?? now).toISOString(),
      durationMs: Math.max(0, (this.ended ?? now) - this.start), tasks, conflicts: this.conflicts,
      mergeable: this.mergeable, ...(this.merge ? { merge: this.merge } : {}),
    });
  }

  /** Coalesce rapid per-task events, with at most one pending write per execution. */
  publish(): Promise<void> {
    this.dirty = true;
    return this.pending ??= Promise.resolve().then(async () => {
      try {
        while (this.dirty) {
          this.dirty = false;
          await this.tracking.store.save(this.snapshot());
        }
      } catch { /* Observation failures are isolated from the execution. */ }
      finally { this.pending = undefined; }
    });
  }
}

export function createTrackedCollaborativeExecution(
  options: CollaborativeExecutionOptions,
  tracking: TrackingOptions,
): TrackedCollaborationExecutionHandle {
  const projection = new TeamProjection(tracking, createCollaborationTaskGraph(options.tasks).tasks);
  const handle = createCollaborativeExecution({
    ...options,
    onEvent: event => {
      try { projection.event(event); } catch { /* Metadata only. */ }
      options.onEvent?.(event);
    },
    onTaskModel: observation => {
      projection.observe(observation);
      options.onTaskModel?.(observation);
    },
  });
  const timer = setInterval(() => void projection.publish(), HEARTBEAT_MS);
  timer.unref();
  const promise = handle.promise.finally(async () => {
    clearInterval(timer);
    projection.finish(options.signal?.aborted ? "cancelled" : "failed");
    await projection.publish();
  });
  return {
    ...handle, promise, runId: projection.runId,
    snapshot: () => projection.snapshot(), recordMerge: result => projection.recordMerge(result),
  };
}
