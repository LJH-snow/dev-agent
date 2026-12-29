import { randomUUID } from "node:crypto";
import { codingEvalLimits, codingEvalMetrics, summarizeCodingEval, type EvalRun, type CodingEvalReport, type ProjectRunStore } from "@dev-agent/agent-core";
import { estimateCost, withSpeedModeOptions, type ModelProvider, type ModelSpeedMode } from "@dev-agent/model";
import { codingEvalCases, runCodingEval } from "./coding-eval.js";
import type { RunSelection } from "./run-models.js";

export { evaluationHistory, validEvaluationEffort as validEffort, validEvalCases, type EvalRun } from "@dev-agent/agent-core";

/** One fixed model per column and the same ordered case set for all columns. */
export function startEvaluation(
  history: ProjectRunStore<EvalRun>, selection: RunSelection, caseIds: readonly string[], maxAttempts: number,
  timeoutMs?: number, effort: ModelSpeedMode = "balanced", extendedOutput = false, repeatOf?: string,
) {
  const limits = extendedOutput ? codingEvalLimits.extended : codingEvalLimits.standard;
  const selected = codingEvalCases.filter(c => caseIds.includes(c.id)).map(c => c.id);
  const now = new Date().toISOString();
  const start = Date.now();
  const controller = new AbortController();
  const run: EvalRun = {
    suite: "js-functions-v1", runId: "eval-" + randomUUID(), startedAt: now, updatedAt: now, durationMs: 0,
    status: "running", caseIds: selected, maxAttempts, timeoutMs: timeoutMs ?? limits.timeoutMs, effort,
    maxOutputTokens: limits.maxOutputTokens,
    ...(repeatOf ? { repeatOf } : {}),
    models: selection.models.map(({ id, label }) => ({
      id, label, report: { ...summarizeCodingEval([], selected.length, "running", 0), status: "queued", costUsd: null, unjudged: 0, bugfixRate: null },
    })),
  };
  let writes = Promise.resolve();
  let saved = false;
  function snapshot(): EvalRun {
    const durationMs = run.status === "running" ? Math.max(run.durationMs, Date.now() - start) : run.durationMs;
    return structuredClone({ ...run, durationMs });
  }
  function publish() {
    run.updatedAt = new Date().toISOString();
    run.durationMs = Math.max(0, Date.now() - start);
    const value = snapshot();
    writes = writes.then(() => history.save(value)).then(() => { saved = true; }, () => { saved = false; });
  }
  async function execute() {
    const heartbeat = setInterval(publish, 30_000);
    heartbeat.unref();
    try {
      for (const [index, model] of selection.models.entries()) {
        if (controller.signal.aborted) break;
        const row = run.models[index]!;
        row.report.status = "running";
        publish();
        let cost: number | null = 0;
        const measured: ModelProvider = {
          id: model.provider.id, model: model.provider.model,
          async chat(messages, options) {
            const reply = await model.provider.chat(messages, withSpeedModeOptions(model.provider, effort, options ?? {}));
            const amount = reply.usage && estimateCost(reply.usage, model.provider.model, selection.pricing);
            cost = amount === undefined || cost === null ? null : cost + amount;
            return reply;
          },
        };
        const update = (report: CodingEvalReport) => {
          row.report = { ...report, ...codingEvalMetrics(report, cost) };
        };
        update(await runCodingEval(measured, {
          caseIds: selected, maxAttempts, timeoutMs: run.timeoutMs, extendedOutput, signal: controller.signal,
          onProgress: report => { update(report); publish(); },
        }));
      }
      run.status = controller.signal.aborted ? "cancelled" : "completed";
    } catch {
      run.status = controller.signal.aborted ? "cancelled" : "failed";
    } finally {
      clearInterval(heartbeat);
      for (const model of run.models) {
        if (model.report.status === "queued" || model.report.status === "running") model.report.status = run.status;
      }
      publish();
      await writes;
    }
    return { run: structuredClone(run), saved };
  }
  return { runId: run.runId, snapshot, cancel: () => controller.abort(), promise: execute() };
}
