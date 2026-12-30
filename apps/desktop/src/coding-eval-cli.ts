import { codingEvalLimits, isUnjudgedEval } from "@dev-agent/agent-core";
import { codingEvalCases } from "./coding-eval.js";
import { compareCodingRuns, prepareRepeat } from "./evaluation-comparison.js";
import { compareEvaluationCategoryLines, formatCategoryBreakdown, summarizeEvaluationByCategory } from "./evaluation-summary.js";
import { evaluationHistory, startEvaluation, validEffort, validEvalCases, type EvalRun } from "./evaluation-runs.js";
import { RunModels } from "./run-models.js";

const usage = [
  "pnpm eval:code [--list [--config PATH] | --history | --report RUN_ID] [--json]",
  "pnpm eval:code --from RUN_ID [--config PATH] [--run [--require-pass]] [--json]",
  "pnpm eval:code --compare BASE_ID,CURRENT_ID [--require-no-regressions] [--json]",
  "pnpm eval:code --run [--config PATH] [--cases ID,ID] [--models default,PROFILE] [--effort fast|balanced|deep] [--attempts 1..3] [--extended-output] [--timeout-ms N] [--require-pass] [--json]",
  "Only --run contacts models. By default it evaluates all tasks once using the current model.",
  "--extended-output raises the per-attempt limit from 1536 to 4096 tokens and the default timeout from 90 to 300 seconds. This can cost more.",
].join("\n");

function parse(args: readonly string[]) {
  const flags = new Map<string, string>();
  const switches = ["--list", "--history", "--run", "--json", "--require-pass", "--help", "--extended-output", "--require-no-regressions"];
  const valued = ["--config", "--models", "--cases", "--effort", "--attempts", "--timeout-ms", "--report", "--from", "--compare"];
  for (let i = args[0] === "--" ? 1 : 0; i < args.length; i++) {
    const key = args[i]!;
    if (flags.has(key)) return;
    if (switches.includes(key)) flags.set(key, "true");
    else if (valued.includes(key) && args[i + 1] && !args[i + 1]!.startsWith("-")) flags.set(key, args[++i]!);
    else return;
  }
  if (["--list", "--history", "--run", "--report", "--help", "--compare"].filter(key => flags.has(key)).length > 1) return;
  if (flags.has("--config") && (flags.has("--history") || flags.has("--report") || flags.has("--compare"))) return;
  if (flags.has("--require-no-regressions") && !flags.has("--compare")) return;
  if (flags.has("--from") && ["--list", "--history", "--report", "--compare", "--help"].some(key => flags.has(key))) return;
  if (flags.has("--require-pass") && !flags.has("--run")) return;
  const overrides = ["--cases", "--models", "--effort", "--attempts", "--timeout-ms", "--extended-output"];
  if ((!flags.has("--run") || flags.has("--from")) && overrides.some(key => flags.has(key))) return;
  const caseIds = flags.get("--cases")?.split(",") ?? codingEvalCases.map(item => item.id);
  const modelIds = flags.get("--models")?.split(",") ?? ["default"];
  const effort = flags.get("--effort") ?? "balanced";
  if (!validEffort(effort)) return;
  const attempts = flags.get("--attempts") ?? "1";
  const limits = flags.has("--extended-output") ? codingEvalLimits.extended : codingEvalLimits.standard;
  const timeout = flags.get("--timeout-ms") ?? String(limits.timeoutMs);
  if (!validEvalCases(caseIds) || !/^[123]$/u.test(attempts) || !/^[1-9]\d{0,5}$/u.test(timeout) || Number(timeout) > limits.maxTimeoutMs) return;
  return { flags, caseIds, modelIds, effort, maxAttempts: Number(attempts), timeoutMs: Number(timeout) };
}

function summary(run: EvalRun) {
  const rows = [`${run.runId} · ${run.status} · ${run.durationMs} ms · ${run.suite} · ${run.effort}`];
  if (run.repeatOf) rows.push("Repeat of " + run.repeatOf);
  rows.push(`Per attempt: up to ${run.maxOutputTokens} output tokens · ${run.timeoutMs} ms`);
  const byCategory = new Map(summarizeEvaluationByCategory(run).map(model => [model.label, model]));
  for (const { label, report: r } of run.models) {
    rows.push(`${label} · ${r.passed}/${r.total} passed · ${r.firstPass} first pass · ${r.unjudged} unjudged · ${r.regressions} regressions · `
      + `${r.attempts} attempts · ${r.totalTokens} known tokens · ${r.unknownUsage} unknown · ${r.costUsd === null ? "cost unavailable" : "$" + r.costUsd.toFixed(8)}`);
    if (r.bugfixRate !== null) rows.push(`  Bug fixes: ${(100 * r.bugfixRate).toFixed(1)}%`);
    const categories = byCategory.get(label);
    if (categories?.categories.length) rows.push(`  ${formatCategoryBreakdown(categories)}`);
    for (const row of r.results) {
      const unjudged = row.status === "cancelled" || isUnjudgedEval(row);
      const checks = unjudged ? "unscored" : row.passedChecks + "/" + row.totalChecks;
      rows.push(`  ${row.id}  ${row.status}  ${checks}  ${row.durationMs} ms${row.reason ? " · " + row.reason : ""}`
        + (row.retryFailure ? " · previous score retained after " + row.retryFailure : ""));
    }
  }
  return rows.join("\n");
}

function describeComparison(result: ReturnType<typeof compareCodingRuns>) {
  const title = result.baselineId + " → " + result.runId;
  if (result.status === "incompatible") return title + "\nCannot compare · " + result.differences.join(", ");
  const { improved, regressed, unchanged, unjudged } = result.summary;
  return [
    title, `${improved} improved · ${regressed} regressed · ${unchanged} unchanged · ${unjudged} unjudged`,
    ...(Array.isArray((result as { categories?: unknown }).categories)
      ? compareEvaluationCategoryLines((result as { categories: Parameters<typeof compareEvaluationCategoryLines>[0] }).categories)
      : []),
    ...result.models.flatMap(model => [
      model.label + " · duration delta " + model.durationDeltaMs + " ms · token delta " + (model.tokenDelta ?? "unavailable"),
      ...model.cases.map(row => "  " + row.id + "  " + row.before + " → " + row.after + " · " + row.change),
    ]),
  ].join("\n");
}

async function main(): Promise<number> {
  const parsed = parse(process.argv.slice(2));
  const json = process.argv.includes("--json");
  const print = (data: unknown, text: string) => console.log(json ? JSON.stringify(data) : text);
  const invalid = () => { console.error(json ? '{"error":"invalid-request"}' : usage); return 2; };
  if (!parsed) return invalid();
  const { flags, caseIds, modelIds, effort, maxAttempts, timeoutMs } = parsed;
  if (flags.has("--help")) { print({ usage }, usage); return 0; }
  const history = evaluationHistory(process.cwd());
  if (flags.has("--compare")) {
    const ids = flags.get("--compare")!.split(",");
    if (ids.length !== 2 || ids[0] === ids[1]) return invalid();
    const runs = await history.list();
    const [base, current] = ids.map(id => runs.find(r => r.runId === id));
    if (!base || !current) return invalid();
    const result = compareCodingRuns(base, current);
    print(result, describeComparison(result));
    const failed = result.status !== "comparable" || result.summary.regressed > 0 || result.summary.unjudged > 0;
    return flags.has("--require-no-regressions") && failed ? 1 : 0;
  }
  if (flags.has("--history") || flags.has("--report")) {
    const runs = await history.list();
    if (flags.has("--report")) {
      const run = runs.find(r => r.runId === flags.get("--report"));
      if (!run || run.status === "running") return invalid();
      print(run, summary(run));
    } else print({ runs }, runs.map(summary).join("\n\n") || "No saved evaluations.");
    return 0;
  }
  let catalog: RunModels;
  try { catalog = new RunModels(flags.get("--config")); }
  catch (error) { if (flags.has("--config")) return invalid(); throw error; }
  let repeat: ReturnType<typeof prepareRepeat>;
  if (flags.has("--from")) {
    const source = (await history.list()).find(r => r.runId === flags.get("--from"));
    repeat = source && prepareRepeat(source, catalog.list());
    if (!repeat) {
      console.error(json ? '{"error":"repeat-unavailable"}' : "Repeat unavailable. Check the saved report and original models.");
      return 2;
    }
    if (!flags.has("--run")) {
      print(repeat, [
        "Preview only · repeat of " + repeat.repeatOf, repeat.labels.join(" / "), repeat.caseIds.join(", "),
        `${repeat.effort} · ${repeat.maxAttempts} attempts · ${repeat.maxOutputTokens} output tokens · ${repeat.timeoutMs} ms per attempt`,
        `Up to ${repeat.maxCalls} calls. Add --run to start. Provider charges may apply.`,
      ].join("\n"));
      return 0;
    }
  } else if (!flags.has("--run")) {
    const models = catalog.list();
    print({ cases: codingEvalCases, models }, [
      usage, "", "Models", ...models.map(m => "  " + m.id + " · " + m.label),
      "", "Cases", ...codingEvalCases.map(c => "  " + c.id + " · " + c.category + " · " + c.title),
    ].join("\n"));
    return 0;
  }
  const selection = catalog.select(repeat?.modelIds ?? modelIds, 2);
  if (!selection) return invalid();
  const active = startEvaluation(history, selection, repeat?.caseIds ?? caseIds, repeat?.maxAttempts ?? maxAttempts,
    repeat?.timeoutMs ?? timeoutMs, repeat?.effort ?? effort, repeat?.extendedOutput ?? flags.has("--extended-output"), repeat?.repeatOf);
  process.once("SIGINT", active.cancel);
  process.once("SIGTERM", active.cancel);
  try {
    const { run, saved } = await active.promise;
    print(run, summary(run));
    if (!saved) console.error(json ? '{"warning":"history-unavailable"}' : "Could not save evaluation history.");
    if (run.status === "cancelled") return 130;
    if (run.status !== "completed") return 1;
    return flags.has("--require-pass") && run.models.some(m => m.report.passed !== m.report.total) ? 1 : 0;
  } finally {
    process.off("SIGINT", active.cancel);
    process.off("SIGTERM", active.cancel);
  }
}

void main().then(code => { process.exitCode = code; }, () => {
  console.error(process.argv.includes("--json") ? '{"error":"evaluation-unavailable"}' : "Evaluation unavailable. Check the configured model and budget.");
  process.exitCode = 1;
});
