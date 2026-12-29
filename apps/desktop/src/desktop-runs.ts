import {
  createTrackedCollaborativeExecution, TeamBoardStore, type TeamBoardRun,
  type CollaborationTask, type TrackedCollaborationExecutionHandle,
} from "@dev-agent/agent-core";
import type { ModelProvider, ModelSpeedMode } from "@dev-agent/model";
import { codingEvalCases } from "./coding-eval.js";
import { compareCodingRuns, compareToPrevious, prepareRepeat } from "./evaluation-comparison.js";
import { evaluationHistory, startEvaluation, validEffort, validEvalCases, type EvalRun } from "./evaluation-runs.js";
import { RunModels, type RunSelection } from "./run-models.js";
import { cleanIssueText } from "./github-issue.js";
import { withDesktopDeadline } from "./deadline.js";

const teamPath = "/api/team-board";
const evalPath = "/api/coding-evals";

export function isRunEndpoint(path: string): boolean {
  return [teamPath, evalPath].some(prefix => path === prefix || path.startsWith(prefix + "/"));
}

const tasks: readonly CollaborationTask[] = [
  {
    id: "architect", title: "Implementation plan", role: "architect", maxAttempts: 1,
    instructions: "Outline a practical implementation plan with tradeoffs and assumptions. Use the language of the request.",
  },
  {
    id: "tester", title: "Acceptance checks", role: "tester", maxAttempts: 1,
    instructions: "Propose test cases, risks and observable acceptance criteria. Use the language of the request.",
  },
  {
    id: "reviewer", title: "Review and synthesis", role: "reviewer", maxAttempts: 1, dependsOn: ["architect", "tester"],
    instructions: "Review both proposals, identify gaps and combine the strongest parts into one actionable plan. Use the language of the request.",
  },
];

function readOnlyTeam(selection: RunSelection, store: TeamBoardStore, prompt: string) {
  const provider = selection.models[0]!.provider;
  const model: ModelProvider = {
    id: provider.id, model: provider.model,
    async chat(messages, options) {
      const deadline = new AbortController();
      const cancel = () => deadline.abort();
      options?.signal?.throwIfAborted();
      options?.signal?.addEventListener("abort", cancel, { once: true });
      try {
        const reply = await withDesktopDeadline(() => provider.chat(messages, {
          tools: [], stream: false, maxTokens: 1024, signal: deadline.signal,
        }), deadline, 120_000, "Team model request timed out");
        if (!reply.content?.trim() || reply.toolCalls?.length) throw new Error("No usable plan");
        return { ...reply, content: cleanIssueText(reply.content.slice(0, 8000)) };
      } finally {
        options?.signal?.removeEventListener("abort", cancel);
      }
    },
  };
  // No editor, filesystem, shell, session transcript or MCP tools are attached to these workers.
  return createTrackedCollaborativeExecution({
    model, tasks, prompt, readOnlyPlan: true, maxParallel: selection.serial ? 1 : 2, maxTurns: 1,
    sessionId: "desktop-plan", workingDirectory: "/plan",
    workspaceProvider: {
      async create(task) { return { mode: "changeset", id: task.id, path: "/plan" }; },
      async inspect() { return { changedFiles: [], additions: 0, deletions: 0 }; },
      async dispose() {},
    },
  }, { store, source: "desktop", pricing: selection.pricing });
}

interface RunResponse { status: number; body: unknown; filename?: string }
const failure = (status: number, code: string): RunResponse => ({ status, body: { code } });

function recent<T extends { runId: string; updatedAt: string }>(items: readonly T[], current?: T) {
  if (!current) return items;
  return [current, ...items.filter(item => item.runId !== current.runId)]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 20);
}

type EvalHandle = ReturnType<typeof startEvaluation>;

/** Requests can observe persisted runs. Only this process's live handles can be cancelled. */
export class DesktopRuns {
  private readonly teams: TeamBoardStore;
  private readonly evaluations: ReturnType<typeof evaluationHistory>;
  private catalog?: RunModels;
  private team?: TrackedCollaborationExecutionHandle;
  private evaluation?: EvalHandle;
  private lastEvaluation?: EvalRun & { persisted: boolean };
  private lastTeam?: TeamBoardRun;
  private readonly answers = new Map<string, { taskId: string; text: string }[]>();

  constructor(projectRoot: string) {
    this.teams = new TeamBoardStore({ projectRoot });
    this.evaluations = evaluationHistory(projectRoot);
  }

  close(): void {
    this.team?.cancel();
    this.evaluation?.cancel();
    this.answers.clear();
  }

  private trackTeam(selection: RunSelection, prompt: string) {
    const team = this.team = readOnlyTeam(selection, this.teams, prompt);
    void team.promise.then(result => {
      if (result.status !== "review") return;
      // Suggestions are available only in this server process. The shared board stores metadata.
      this.answers.set(team.runId, result.tasks.map((task, i) => ({
        taskId: "task-" + (i + 1), text: cleanIssueText(task.text.slice(0, 4000)),
      })));
      if (this.answers.size > 5) this.answers.delete(this.answers.keys().next().value!);
    }).catch(() => undefined).finally(() => {
      this.lastTeam = team.snapshot();
      this.team = undefined;
    });
    return team.runId;
  }

  private trackEvaluation(selection: RunSelection, options: {
    caseIds: readonly string[]; maxAttempts: number; effort: ModelSpeedMode;
    extendedOutput: boolean; timeoutMs?: number; repeatOf?: string;
  }) {
    const handle = this.evaluation = startEvaluation(
      this.evaluations, selection, options.caseIds, options.maxAttempts, options.timeoutMs,
      options.effort, options.extendedOutput, options.repeatOf,
    );
    void handle.promise.then(({ run, saved }) => { this.lastEvaluation = { ...run, persisted: saved }; })
      .finally(() => { this.evaluation = undefined; });
    return handle.runId;
  }

  private async listEvaluations(): Promise<readonly (EvalRun & { persisted?: boolean })[]> {
    const items = await this.evaluations.list();
    const active = this.evaluation;
    const snapshot = active?.snapshot();
    // Never expose a terminal state until its ordered history writes have settled.
    if (active && snapshot?.status !== "running") {
      const { run, saved } = await active.promise;
      return recent<EvalRun & { persisted?: boolean }>(items, { ...run, persisted: saved });
    }
    // A saved record may have been replaced or expired in a different process. Only unsaved runs need a local copy.
    return recent(recent(items, this.lastEvaluation?.persisted === false ? this.lastEvaluation : undefined), snapshot);
  }

  async request(method: string, url: URL, body?: Record<string, unknown>): Promise<RunResponse> {
    const path = url.pathname;
    const team = path === teamPath;
    if (url.search) {
      const ids = url.searchParams.get("compare")?.split(",");
      if (method !== "GET" || path !== evalPath || [...url.searchParams].length !== 1
        || ids?.length !== 2 || ids[0] === ids[1]
        || ids.some(id => !/^eval-[a-f0-9-]{36}$/u.test(id))) return failure(400, "invalid-request");
      const history = await this.listEvaluations();
      const [base, current] = ids.map(id => history.find(item => item.runId === id));
      if (!base || !current) return failure(404, "unknown-evaluation");
      return { status: 200, body: compareCodingRuns(base, current) };
    }
    if (method === "GET" && (team || path === evalPath)) {
      const models = (this.catalog ??= new RunModels()).list();
      if (team) {
        let saved = await this.teams.list();
        const active = this.team;
        const snapshot = active?.snapshot();
        if (active && snapshot?.status !== "running") {
          await active.promise.catch(() => undefined);
          saved = await this.teams.list();
        }
        const runs = recent(recent(saved, this.lastTeam), snapshot).map(run => ({
          ...run,
          ...(run.status === "running" ? {} : {
            persisted: saved.some(item => item.runId === run.runId && item.status === run.status),
          }),
          canCancel: this.team?.runId === run.runId && run.status === "running",
          outputs: this.answers.get(run.runId),
        }));
        return { status: 200, body: { models, runs } };
      }
      const history = await this.listEvaluations();
      const runs = history.map(run => {
        const plan = run.persisted === false ? undefined : prepareRepeat(run, models);
        return {
          ...run, canCancel: this.evaluation?.runId === run.runId && run.status === "running",
          ...(plan ? { repeatRevision: plan.revision } : {}),
          comparison: compareToPrevious(run, history),
        };
      });
      return { status: 200, body: { models, cases: codingEvalCases, runs } };
    }
    const report = /^\/api\/coding-evals\/(eval-[0-9a-f-]{36})\/report$/u.exec(path);
    if (method === "GET" && report) {
      const run = (await this.listEvaluations()).find(item => item.runId === report[1]);
      if (!run) return failure(404, "unknown-evaluation");
      if (run.status === "running") return failure(409, "evaluation-running");
      return { status: 200, body: run, filename: run.runId + ".json" };
    }
    if (method === "DELETE") {
      const handle = path === teamPath + "/" + this.team?.runId ? this.team
        : path === evalPath + "/" + this.evaluation?.runId ? this.evaluation : undefined;
      if (!handle || handle.snapshot().status !== "running") return failure(409, "run-not-active");
      handle.cancel();
      return { status: 200, body: { runId: handle.runId } };
    }
    if (method !== "POST" || (!team && path !== evalPath)) return failure(404, "unknown-operation");
    if (!body || body.confirm !== true) return failure(400, "confirmation-required");
    if (this.team || this.evaluation) return failure(409, "run-active");
    const catalog = this.catalog ??= new RunModels();
    const fields = Object.keys(body);
    if (!team && Object.hasOwn(body, "repeatOf")) {
      const { repeatOf, revision } = body;
      if (fields.length !== 3 || typeof repeatOf !== "string" || !/^eval-[a-f0-9-]{36}$/u.test(repeatOf)
        || typeof revision !== "string" || !/^[a-f0-9]{64}$/u.test(revision)) return failure(400, "invalid-request");
      const source = (await this.evaluations.list()).find(run => run.runId === repeatOf);
      if (!catalog.settingsUnchanged()) return failure(409, "model-config-changed");
      const plan = source && prepareRepeat(source, catalog.list());
      if (!plan || plan.revision !== revision) return failure(409, "stale-evaluation");
      // The history read yielded. Recheck ownership before constructing the new live handle.
      if (this.team || this.evaluation) return failure(409, "run-active");
      let pair: RunSelection | undefined;
      try { pair = catalog.select(plan.modelIds, 2); }
      catch { return failure(409, "budget-unavailable"); }
      if (!pair) return failure(409, "stale-evaluation");
      return { status: 202, body: { runId: this.trackEvaluation(pair, plan) } };
    }
    let selection;
    try { selection = catalog.select(team ? [body.modelId] : body.modelIds, team ? 1 : 2); }
    catch { return failure(409, "budget-unavailable"); }
    if (!selection) return failure(400, "invalid-model");
    let runId: string;
    if (team) {
      if (fields.length !== 3 || typeof body.prompt !== "string" || !body.prompt.trim()
        || body.prompt.length > 4000 || body.prompt.includes("\0")) return failure(400, "invalid-request");
      runId = this.trackTeam(selection, body.prompt.trim());
    } else {
      const effort = body.effort === undefined ? "balanced" : body.effort;
      if (!validEffort(effort) || fields.some(key => !["modelIds", "caseIds", "maxAttempts", "confirm", "effort", "extendedOutput"].includes(key))
        || (body.extendedOutput !== undefined && typeof body.extendedOutput !== "boolean")
        || !validEvalCases(body.caseIds)
        || typeof body.maxAttempts !== "number" || !Number.isInteger(body.maxAttempts)
        || body.maxAttempts < 1 || body.maxAttempts > 3) return failure(400, "invalid-request");
      runId = this.trackEvaluation(selection, {
        caseIds: body.caseIds, maxAttempts: body.maxAttempts, effort, extendedOutput: body.extendedOutput === true,
      });
    }
    return { status: 202, body: { runId } };
  }
}
