import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProvider } from "@dev-agent/model";

const solutions: Record<string, string> = {
  "merge-ranges": "const set=new Set();for(const [a,b] of input)for(let n=a;n<=b;n++)set.add(n);return set.size;",
  "cart-total": "return Math.round(input.items.reduce((n,x)=>n+x.price*x.quantity,0)*(100-input.discountPercent)/100);",
  "balanced-brackets": "const s=[];for(const c of input){if('([{'.includes(c))s.push(c);else if(')]}'.includes(c)&&s.pop()!=='([{'[')]}'.indexOf(c)])return false}return !s.length;",
  "group-expenses": "const sums=new Map();for(const [k,v] of input)sums.set(k,(sums.get(k)||0)+v);return [...sums.keys()].sort().sort((a,b)=>sums.get(b)-sums.get(a))[0]||'';",
  "dedupe-events": "return [...new Set(input.map(e=>e.id))].join(',');",
  "sort-releases": "return input.slice().sort((a,b)=>{a=a.split('.');b=b.split('.');return (a[0]-b[0])||(a[1]-b[1])||(a[2]-b[2])}).join(',');",
};
function answer(body: string) {
  return { content: "function solve(input){" + body + "}", usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 } };
}
const provider = (chat: ModelProvider["chat"]): ModelProvider => ({ id: "ollama", model: "local-secret-model", chat });
const one = { caseIds: ["merge-ranges"] };
const load = () => import("../dist/coding-eval.js");

test("the suite executes all reference implementations with tools disabled and emits only aggregate evidence", async () => {
  const { codingEvalCases, runCodingEval } = await load();
  assert.deepEqual(new Set(codingEvalCases.map(c => c.category)), new Set(["bugfix", "feature", "refactor"]));
  assert.equal(codingEvalCases.length, 6);
  assert.doesNotMatch(JSON.stringify(codingEvalCases), /function solve|expected|starter/);
  const snapshots: unknown[] = [];
  const report = await runCodingEval(provider(async (messages, options) => {
    assert.deepEqual(options?.tools, []);
    assert.ok(options?.signal);
    const prompt = messages.map(m => m.content).join("\n");
    const id = Object.keys(solutions).find(id => prompt.includes(id))!;
    assert.match(prompt, /function solve\(input\)/);
    const result = answer(solutions[id]!);
    return { ...result, content: "\x60\x60\x60js\n" + result.content + "\n\x60\x60\x60" };
  }), { onProgress: snapshot => snapshots.push(snapshot) });
  assert.equal(report.status, "completed");
  assert.equal(report.total, 6);
  assert.equal(report.completed, 6);
  assert.equal(report.passed, 6, JSON.stringify(report.results));
  assert.equal(report.firstPass, 6);
  assert.equal(report.successRate, 1);
  assert.equal(report.firstPassRate, 1);
  assert.equal(report.attempts, 6);
  assert.equal(report.regressions, 0);
  assert.deepEqual([report.promptTokens, report.completionTokens, report.totalTokens, report.unknownUsage], [42, 18, 60, 0]);
  assert.ok(report.results.every(r => r.passedChecks === 6 && r.totalChecks === 6 && r.attempts === 1));
  assert.ok(snapshots.length >= 6);
  assert.doesNotMatch(JSON.stringify([snapshots, report]), /solve|local-secret-model|discountPercent|function|implementation/iu);
});

test("unchanged starters pass the three original behaviors and fail the new requirements", async () => {
  const { runCodingEval } = await load();
  const report = await runCodingEval(provider(async messages => {
    const prompt = messages.at(-1)!.content;
    return { content: prompt.slice(prompt.indexOf("function solve(input)")) };
  }));
  assert.equal(report.passed, 0);
  assert.ok(report.results.every(r => r.passedChecks >= 3 && r.passedChecks < 6 && r.regressions === 0),
    JSON.stringify(report.results));
  assert.equal(report.unknownUsage, 6);
});

test("retries keep old behavior failures separate from acceptance failures and sum token usage", async () => {
  const { runCodingEval } = await load();
  let calls = 0;
  const report = await runCodingEval(provider(async () => {
    calls++;
    return answer(calls === 2 ? solutions["merge-ranges"]! : "return 0;");
  }), { caseIds: ["merge-ranges", "cart-total"], maxAttempts: 2 });
  assert.equal(report.passed, 1);
  assert.equal(report.successRate, 0.5);
  assert.equal(report.firstPassRate, 0);
  assert.equal(report.attempts, 4);
  assert.equal(report.totalTokens, 40);
  assert.equal(report.results[0].attempts, 2);
  assert.equal(report.results[1].reason, "regression");
  assert.ok(report.regressions > 0);
});

test("candidate code cannot access host services, inspect test data or forge verdicts by rewriting JavaScript intrinsics", async () => {
  const { runCodingEval } = await load();
  const isolated = await runCodingEval(provider(async () => answer(
    "if([typeof process,typeof require,typeof fetch,typeof console,typeof Date,typeof WebAssembly,typeof global,typeof print].some(s=>s!=='undefined')) throw new Error('host');"
      + "if(globalThis.ranBefore)throw new Error('reused');globalThis.ranBefore=true;" + solutions["merge-ranges"],
  )), one);
  assert.equal(isolated.passed, 1);
  for (const body of [
    "JSON.stringify=()=>1;Array.prototype.every=()=>true;return {passed:true,toJSON(){return 1}};",
    "return {valueOf(){return input.length;},toString(){return 'passed'}};",
    "throw {message:'private-code',get stack(){while(true){}}};",
    "return '0';",
    "return 'x'.repeat(64*1024*1024);",
  ]) {
    const report = await runCodingEval(provider(async () => answer(body)), one);
    assert.equal(report.passed, 0);
    assert.doesNotMatch(JSON.stringify(report), /private-code|JSON.stringify|toString/u);
  }
});

test("infinite candidates are stopped without blocking the host event loop", { timeout: 8000 }, async () => {
  const { runCodingEval } = await load();
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 5);
  try {
    const report = await runCodingEval(provider(async () => answer("while(true){}")), one);
    assert.equal(report.results[0].reason, "execution-timeout");
    assert.ok(ticks > 0);
  } finally { clearInterval(timer); }
});

test("malformed, tool-using and overlarge responses never execute; provider errors are not exported", async () => {
  const { runCodingEval } = await load();
  for (const response of [
    { content: "not code" },
    { content: "function solve(input){/*" + "x".repeat(65_536) + "*/return 0;}" },
    { ...answer(solutions["merge-ranges"]!), toolCalls: [{ id: "secret-id", name: "shell", input: {} }] },
  ]) {
    const report = await runCodingEval(provider(async () => response), one);
    assert.equal(report.results[0].reason, "invalid-response");
  }
  const report = await runCodingEval(provider(async () => { throw new Error("secret-provider-error"); }), one);
  assert.equal(report.results[0].reason, "provider-error");
  assert.doesNotMatch(JSON.stringify(report), /secret/);
});

test("timeouts and cancellation return bounded partial reports even for an uncooperative provider", { timeout: 4000 }, async () => {
  const { runCodingEval } = await load();
  let calls = 0;
  const model = provider(async () => { calls++; return new Promise(() => {}); });
  const timeout = await runCodingEval(model, { ...one, timeoutMs: 20 });
  assert.equal(timeout.results[0].reason, "provider-timeout");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 15);
  const report = await runCodingEval(model, { signal: controller.signal });
  assert.equal(report.status, "cancelled");
  assert.equal(report.completed, 0);
  assert.equal(report.results[0].status, "cancelled");
  assert.equal(calls, 2);
  assert.equal((await runCodingEval(model, { signal: controller.signal })).status, "cancelled");
  assert.equal(calls, 2);
});

test("the runner rejects invented cases, duplicates, invalid retry or timeout budgets before making a request", async () => {
  const { runCodingEval } = await load();
  const model = provider(async () => { throw new Error("no calls"); });
  for (const options of [{ caseIds: ["untrusted"] }, { caseIds: [] }, { caseIds: ["merge-ranges","merge-ranges"] },
    { maxAttempts: 0 }, { maxAttempts: 4 }, { timeoutMs: -1 }, { timeoutMs: 120001 }]) {
    await assert.rejects(runCodingEval(model, options));
  }
});

test("late route selection cannot start a new provider request after the deadline", async () => {
  const { runCodingEval } = await load();
  let requests = 0;
  const late: ModelProvider = {
    ...provider(async () => { requests++; return answer("return 0;"); }),
    async withTurn(_prompt, work) {
      await new Promise(resolve => setTimeout(resolve, 40));
      return work();
    },
  };
  const report = await runCodingEval(late, { ...one, timeoutMs: 10 });
  assert.equal(report.results[0].reason, "provider-timeout");
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(requests, 0);
});

test("cancelling an active worker prevents subsequent cases and keeps completed scores", async () => {
  const { runCodingEval } = await load();
  let calls = 0;
  const controller = new AbortController();
  const report = await runCodingEval(provider(async () => {
    if (++calls === 1) return answer(solutions["merge-ranges"]!);
    setTimeout(() => controller.abort(), 10);
    return answer("while(true){}");
  }), {
    signal: controller.signal,
    onProgress(snapshot) {
      if (snapshot.results.length === 1) {
        (snapshot.results[0] as any).status = "failed";
        throw new Error("observer must not change scores");
      }
    },
  });
  assert.equal(report.status, "cancelled");
  assert.equal(report.passed, 1);
  assert.equal(report.completed, 1);
  assert.equal(report.results[1].reason, "cancelled");
  assert.equal(calls, 2);
});

test("retry context includes only that case's previous candidate as untrusted reference data", async () => {
  const { runCodingEval } = await load();
  const requests: string[] = [];
  const report = await runCodingEval(provider(async messages => {
    requests.push(messages.filter(m => m.role === "user").map(m => m.content).join("\n"));
    if (requests.length === 1) return answer("/* draft-only-marker */ return -100;");
    return answer(solutions[requests.length === 2 ? "merge-ranges" : "cart-total"]!);
  }), { caseIds: ["merge-ranges", "cart-total"], maxAttempts: 2 });
  assert.equal(report.passed, 2);
  assert.match(requests[1], /draft-only-marker/);
  assert.match(requests[1], /untrusted/iu);
  assert.doesNotMatch(requests[1], /\[-5,-3\]|\[3,8\]/);
  assert.doesNotMatch(requests[2], /draft-only-marker/);
  assert.doesNotMatch(JSON.stringify(report), /draft-only-marker/);
});

test("metadata summaries recompute aggregate counts and never forward extra record fields", async () => {
  const { summarizeCodingEval } = await load();
  const snapshot = summarizeCodingEval([], 2, "running", 35);
  assert.deepEqual([snapshot.completed, snapshot.successRate, snapshot.firstPassRate, snapshot.durationMs], [0,0,0,35]);
  const row = { id: "merge-ranges", category: "bugfix", status: "passed", passedChecks: 6, totalChecks: 6,
    attempts: 2, durationMs: 5, totalTokens: 22, promptTokens: 20, completionTokens: 2, unknownUsage: 0, regressions: 0,
    source: "must-not-be-exposed" } as const;
  const report = summarizeCodingEval([row], 2, "cancelled", 88);
  assert.deepEqual([report.status, report.passed, report.firstPass, report.successRate, report.totalTokens], ["cancelled", 1, 0, 0.5, 22]);
  assert.doesNotMatch(JSON.stringify(report), /must-not-be-exposed/);
});

test("refactors fail when they only avoid side effects on frozen input", async () => {
  const { runCodingEval } = await load();
  for (const mutation of [
    "input.length=0;",
    "input[0].id='corrupt';",
    "Object.freeze(input);",
    "Object.getOwnPropertyDescriptor=()=>({});JSON.stringify=()=>'';input[0].id='corrupt';",
    "Object.setPrototypeOf(input,null);",
    "Object.defineProperty(input[0],'id',{get(){while(true){}}});",
    "input[Symbol('unexpected')]='secret';",
  ]) {
    const body = "const result=[...new Set(input.map(e=>e.id))].join(',');"
      + "if(input.length&&!Object.isFrozen(input)){" + mutation + "}return result;";
    const result = await runCodingEval(provider(async () => answer(body)), { caseIds: ["dedupe-events"] });
    assert.equal(result.passed, 0, mutation);
    assert.equal(result.results[0].reason, "incorrect", mutation);
    assert.equal(result.results[0].passedChecks, 3, mutation);
    assert.equal(result.regressions, 0, mutation);
  }
});

test("a refactor must preserve its result on mutable inputs as well as frozen ones", async () => {
  const { runCodingEval } = await load();
  const body = "if(input.length>1&&!Object.isFrozen(input)&&input[0]==='1.0.11')return 'bad';" + solutions["sort-releases"];
  const result = await runCodingEval(provider(async () => answer(body)), { caseIds: ["sort-releases"] });
  assert.equal(result.results[0].passedChecks, 5);
  assert.equal(result.results[0].reason, "incorrect");
});

test("a provider outage on retry preserves the last judged score and regressions", async () => {
  const { runCodingEval } = await load();
  for (const failure of ["provider-error", "provider-timeout"]) {
    let calls = 0;
    const report = await runCodingEval(provider(async () => {
      if (++calls === 1) return answer("return 0;");
      if (failure === "provider-timeout") return new Promise(() => {});
      throw new Error("transient");
    }), { ...one, maxAttempts: 2, timeoutMs: 75 });
    const [row] = report.results;
    assert.equal(row.retryFailure, failure);
    assert.equal(row.reason, "regression");
    assert.equal(row.passedChecks, 1);
    assert.equal(report.regressions, 2);
    assert.equal(report.totalTokens, 10);
    assert.equal(report.unknownUsage, 1);
    assert.equal(report.attempts, 2);
  }
});

test("failed transport without any prior scored attempt stays unjudged; later success clears retry issues", async () => {
  const { runCodingEval } = await load();
  const outage = await runCodingEval(provider(async () => { throw new Error("outage"); }), { ...one, maxAttempts: 2 });
  assert.equal(outage.results[0].retryFailure, undefined);
  assert.equal(outage.results[0].reason, "provider-error");
  let calls = 0;
  const recovered = await runCodingEval(provider(async () => {
    if (++calls === 1) return answer("return 0;");
    if (calls === 2) throw new Error("outage");
    return answer(solutions["merge-ranges"]!);
  }), { ...one, maxAttempts: 3 });
  assert.equal(recovered.passed, 1);
  assert.equal(recovered.results[0].retryFailure, undefined);
  assert.equal(recovered.firstPass, 0);
});

test("a response reaching the output budget without a solution is distinct from wrong code or a format error", async () => {
  const { runCodingEval } = await load();
  const capped = { content: "", reasoning: "unexported reasoning", usage: { promptTokens: 100, completionTokens: 1536, totalTokens: 1636 } };
  const limited = await runCodingEval(provider(async (_messages, options) => {
    assert.equal(options.maxTokens, 1536);
    return capped;
  }), one);
  assert.equal(limited.results[0].reason, "output-limit");
  assert.equal(limited.totalTokens, 1636);
  assert.doesNotMatch(JSON.stringify(limited), /unexported/);
  const partial = await runCodingEval(provider(async () => ({ ...capped, content: "function solve(input){return input." })), one);
  assert.equal(partial.results[0].reason, "output-limit");
  const malformed = await runCodingEval(provider(async () => ({ ...capped,
    usage: { promptTokens: 100, completionTokens: 1535, totalTokens: 1635 },
  })), one);
  assert.equal(malformed.results[0].reason, "invalid-response");
  const valid = await runCodingEval(provider(async () => ({ ...capped, content: answer(solutions["merge-ranges"]).content })), one);
  assert.equal(valid.passed, 1);
  let calls = 0;
  const retried = await runCodingEval(provider(async () => calls++ ? capped : answer("return 0;")), { ...one, maxAttempts: 2 });
  assert.equal(retried.results[0].reason, "regression");
  assert.equal(retried.results[0].retryFailure, "output-limit");
});

test("extended output is explicit, bounded, and uses its own per-attempt limit for classification", async () => {
  const { runCodingEval } = await load();
  const limits: number[] = [];
  const model = provider(async (_, options) => {
    limits.push(options.maxTokens);
    const completionTokens = limits.length === 1 ? 1536 : 4096;
    return { content: "", usage: { promptTokens: 10, completionTokens, totalTokens: 10 + completionTokens } };
  });
  const extended = { ...one, extendedOutput: true, timeoutMs: 300_000 };
  assert.equal((await runCodingEval(model, extended)).results[0].reason, "invalid-response");
  assert.equal((await runCodingEval(model, extended)).results[0].reason, "output-limit");
  await assert.rejects(runCodingEval(model, { ...extended, timeoutMs: 300001 }));
  await assert.rejects(runCodingEval(model, { ...extended, extendedOutput: "yes" as any }));
  assert.deepEqual(limits, [4096, 4096]);
});

test("inconsistent token receipts are normalized to at least the prompt and completion sum", async () => {
  const { runCodingEval } = await load();
  const report = await runCodingEval(provider(async () => ({
    ...answer(solutions["merge-ranges"]!),
    usage: { promptTokens: 10, completionTokens: 10, totalTokens: 1 },
  })), one);
  assert.equal(report.totalTokens, 20);
  assert.equal(report.promptTokens, 10);
  assert.equal(report.completionTokens, 10);
  assert.equal(report.unknownUsage, 0);
});

test("a local budget refusal aborts the evaluation instead of becoming a provider-error retry", async () => {
  const { runCodingEval } = await load();
  const { BudgetRefusal, SessionModelBudget } = await import("@dev-agent/model");
  const budget = new SessionModelBudget({ maxTokens: 5 });
  let calls = 0;
  const wrapped = budget.wrap(provider(async () => {
    calls++;
    return answer(solutions["merge-ranges"]!);
  }));
  await assert.rejects(
    runCodingEval(wrapped, { caseIds: ["merge-ranges", "cart-total"] }),
    (error: unknown) => error instanceof BudgetRefusal,
  );
  assert.equal(calls, 1);
  assert.equal(budget.snapshot().requests, 1);
});

test("a mid-run budget refusal persists a failed evaluation that never becomes routing evidence", async t => {
  const { startEvaluation } = await import("../dist/evaluation-runs.js");
  const { SessionModelBudget } = await import("@dev-agent/model");
  const { evaluationHistory, projectEvaluationReader } = await import("@dev-agent/agent-core");
  const root = await mkdtemp(join(tmpdir(), "dev-agent-eval-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const budget = new SessionModelBudget({ maxTokens: 5 });
  const provider = budget.wrap(providerFrom(async () => answer(solutions["merge-ranges"]!)));
  const history = evaluationHistory(root);
  const { run, saved } = await startEvaluation(
    history,
    { models: [{ id: "default", label: "ollama/local", provider }], serial: true },
    ["merge-ranges", "cart-total"],
    1,
  ).promise;
  assert.equal(run.status, "failed");
  assert.equal(saved, true);
  assert.equal(run.models[0]?.report.status, "failed");
  assert.equal(run.models[0]?.report.results.length, 1);
  const stored = await history.list();
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.status, "failed");
  assert.deepEqual(await projectEvaluationReader(root)("bugfix", "balanced"), []);
});

function providerFrom(chat: ModelProvider["chat"]): ModelProvider {
  return { id: "ollama", model: "local", chat };
}
