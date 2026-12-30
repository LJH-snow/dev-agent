import "../../../scripts/isolated-test-home.mjs";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createDesktopServer } from "../dist/server.js";

const token = "team-eval-token";
const answer = "function solve(input){const seen = new Set(); for(const [a,b] of input)for(let n=a;n<=b;n++)seen.add(n); return seen.size;}";
const plan = { modelId: "default", prompt: "A private-proposal-411. Explain invoice queue performance.", confirm: true };
const evaluation = { modelIds: ["default"], caseIds: ["merge-ranges"], maxAttempts: 1, confirm: true };

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as any).port;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function fixture(t: TestContext, overrides: object = {}) {
  const home = await mkdtemp(join(tmpdir(), "dev-agent-lab-"));
  const root = join(home, "project");
  await mkdir(root);
  await mkdir(join(home, ".dev-agent"));
  const calls: any[] = [];
  let reply: (input: any) => string | Promise<string> = () => answer;
  const http = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const request = JSON.parse(body);
    calls.push(request);
    const content = await reply(request);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: { role: "assistant", content }, done: true,
      prompt_eval_count: 7, eval_count: 3 }));
  });
  const previous = { ...process.env };
  const keys = Object.keys(previous).filter(key => key.startsWith("DEV_AGENT_"));
  for (const key of keys) delete process.env[key];
  process.env.HOME = home;
  process.env.OLLAMA_BASE_URL = await listen(http);
  await writeFile(join(home, ".dev-agent", "config.json"), JSON.stringify({
    defaultProvider: "ollama", defaultModel: "swift-model",
    profiles: { careful: { provider: "ollama", model: "careful-model" } },
    pricing: { "swift-model": { inputPerMillion: 1, outputPerMillion: 2 } },
    ...overrides,
  }));
  let server: Server;
  let base = "";
  async function restart(workspaceRoot = root) {
    if (server) await close(server);
    server = createDesktopServer({ workspaceRoot, capabilityToken: token });
    base = await listen(server);
  }
  t.after(async () => {
    if (server) await close(server);
    await close(http);
    for (const key of [...keys, "HOME", "OLLAMA_BASE_URL"]) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(home, { force: true, recursive: true });
  });
  await restart();
  const request = (path: string, data?: object, extra = {}, method = data ? "POST" : "GET") =>
    fetch(base + "/api/" + path, {
      method, headers: { "content-type": "application/json", "x-dev-agent-capability": token, ...extra },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  const json = async (path: string, data?: object) => {
    const res = await request(path, data);
    assert.equal(res.status, data ? 202 : 200, path + " " + res.status);
    return await res.json() as any;
  };
  async function done(path: string, id: string) {
    for (let i = 0; i < 300; i++) {
      const run = (await json(path)).runs.find(item => item.runId === id);
      if (run && run.status !== "running") return run;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail("run never reached terminal status");
  }
  return { home, root, calls, request, json, done, restart, setReply: (value: typeof reply) => { reply = value; } };
}

test("a finished two-model evaluation guides the next matching chat in the same Desktop session only on opt-in", async t => {
  const { request, json, done, calls, setReply, root, restart } = await fixture(t, {
    profiles: { swift: { provider: "ollama", model: "swift-model" }, careful: { provider: "ollama", model: "careful-model" } },
    routing: { profiles: { balanced: ["swift", "careful"], deep: ["swift", "careful"] } },
    pricing: {
      "swift-model": { inputPerMillion: 1, outputPerMillion: 1 },
      "careful-model": { inputPerMillion: 10, outputPerMillion: 10 },
    },
  });
  const sessionId = "desktop-default";
  const state = () => json("model-routing?sessionId=" + sessionId);
  const chat = async (message: string) => {
    const response = await request("chat", { sessionId, message });
    assert.equal(response.status, 200);
    await response.text();
    return calls.at(-1).model;
  };
  const toggle = async (useEvaluations: boolean) => {
    const response = await request("model-routing", { sessionId, useEvaluations });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as any).useEvaluations, useEvaluations);
  };
  const bug = "修复订单合计的舍入错误 private-checkout-123";
  setReply(input => {
    const prompt = input.messages[0]?.content;
    if (!prompt?.startsWith("JavaScript task")) return "Done";
    if (input.model === "swift-model") return "function solve(input){return 0;}";
    return prompt.includes("merge-ranges") ? answer :
      "function solve(input){return Math.round(input.items.reduce((n,x)=>n+x.price*x.quantity,0)*(100-input.discountPercent)/100);}";
  });
  assert.equal(await chat(bug), "swift-model");
  const { runId } = await json("coding-evals", {
    ...evaluation, caseIds: ["merge-ranges", "cart-total"], modelIds: ["default", "careful"],
  });
  const report = await done("coding-evals", runId);
  assert.deepEqual(report.models.map(m => m.report.passed), [0, 2]);
  assert.equal(await chat(bug), "swift-model");
  assert.equal((await state()).useEvaluations, false);
  assert.equal((await request("model-routing", { sessionId, useEvaluations: "false" })).status, 400);
  assert.equal((await request("model-routing", { sessionId, useEvaluations: true, mode: "auto" })).status, 400);
  assert.equal((await request("model-routing", { sessionId, useEvaluations: true }, { "x-dev-agent-capability": "wrong" })).status, 403);
  await toggle(true);
  assert.equal(await chat(bug), "careful-model");
  const { last } = await state();
  assert.equal(last.reason, "evaluation");
  assert.equal(last.evaluation.category, "bugfix");
  assert.equal(last.evaluation.status, "selected");
  assert.deepEqual(last.evaluation.comparisons, [{
    runId, updatedAt: report.updatedAt, opponent: "ollama/swift-model", passed: 2, otherPassed: 0, total: 2,
  }]);
  assert.doesNotMatch(JSON.stringify(last), /private-checkout|function solve|JavaScript task|\.dev-agent/);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /eval-|merge-ranges|function solve/);
  assert.equal(await chat("Implement a search filter"), "swift-model");
  assert.equal((await state()).last.evaluation.status, "insufficient");
  assert.equal(await chat("Debug and fix order totals"), "swift-model"); // deep has no comparable data
  assert.equal(await chat("Explain the checkout"), "swift-model");
  assert.equal((await state()).last.evaluation, undefined);
  await toggle(false);
  assert.equal(await chat(bug), "swift-model");
  assert.equal(calls.length, 11, "only four benchmark calls and seven user requests");
  await restart(root);
  assert.equal((await state()).useEvaluations, false);
  await toggle(true);
  assert.equal(await chat(bug), "careful-model");
});

test("team and evaluation routes require local capability and exact opt-in without dispatching on bad input", async t => {
  const { calls, request, json } = await fixture(t);
  const memory = await request("project-memory");
  assert.equal(memory.status, 200);
  assert.equal(memory.headers.get("cache-control"), "no-store");
  assert.equal(memory.headers.get("x-content-type-options"), "nosniff");
  for (const path of ["team-board", "coding-evals"]) {
    assert.equal((await request(path, undefined, { origin: "https://foreign.invalid" })).status, 403);
    assert.equal((await request(path, undefined, { "x-dev-agent-capability": "wrong" })).status, 403);
    const page = await json(path);
    assert.equal(page.models[0].id, "default");
    assert.deepEqual(page.runs, []);
    assert.equal((await request(path, { confirm: false })).status, 400);
  }
  for (const bad of [
    { modelIds: ["default", "default"] }, { maxAttempts: 4 }, { maxAttempts: 1.5 }, { caseIds: [] },
    { caseIds: ["unknown"] }, { caseIds: ["merge-ranges", "merge-ranges"] }, { modelIds: ["http://elsewhere"] },
    { confirm: false }, { code: "process.exit(0)" }, { command: "no" },
  ]) assert.equal((await request("coding-evals", { ...evaluation, ...bad })).status, 400);
  for (const bad of [{ prompt: " " }, { prompt: "x".repeat(4001) }, { confirm: false }, { tools: ["shell"] }]) {
    assert.equal((await request("team-board", { ...plan, ...bad })).status, 400);
  }
  assert.equal(calls.length, 0);
});

test("a real three-role graph runs two independent workers before review, then recovers metadata only", async t => {
  const { json, setReply, calls, done, restart, root, home } = await fixture(t);
  let wake!: () => void;
  const release = new Promise<void>(resolve => { wake = resolve; });
  setReply(async request => {
    await release;
    const msg = JSON.stringify(request.messages);
    return msg.includes("TASK ID: reviewer") ? "combined proposal" : msg.includes("TASK ID: tester") ? "test strategy" : "architecture answer";
  });
  const { runId } = await json("team-board", plan);
  try {
    for (let i = 0; i < 80 && calls.length < 2; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(calls.length, 2);
    const active = (await json("team-board")).runs[0];
    assert.equal(active.canCancel, true);
    assert.equal(active.tasks.filter(task => task.status === "running").length, 2);
    assert.deepEqual(active.tasks[2].dependsOn, ["task-1", "task-2"]);
  } finally { wake(); }
  const run = await done("team-board", runId);
  assert.equal(run.status, "review");
  assert.equal(run.mergeable, false);
  assert.equal(run.completed, 3);
  assert.equal(run.tokens, 30);
  assert.ok(Math.abs(run.costUsd - 0.000039) < 1e-10);
  assert.equal(run.outputs.at(-1).text, "combined proposal");
  assert.equal(calls.length, 3);
  assert.match(JSON.stringify(calls[2].messages), /test strategy/);
  assert.match(JSON.stringify(calls[2].messages), /architecture answer/);
  assert.ok(calls.every(request => !request.tools?.length));
  assert.deepEqual(await readdir(root), []);
  await restart();
  const saved = await done("team-board", runId);
  assert.equal(saved.canCancel, false);
  assert.doesNotMatch(JSON.stringify(saved), /private-proposal|architecture answer|combined proposal|test strategy/);
  await restart(home);
  assert.deepEqual((await json("team-board")).runs, []);
});

test("a model comparison executes the same checks, accounts for retries, and exports no code after restart", async t => {
  const { json, request, calls, setReply, done, restart, home } = await fixture(t);
  const page = await json("coding-evals");
  const ids = page.models.map(m => m.id);
  assert.equal(ids.length, 2);
  assert.ok(page.cases.length >= 5);
  setReply(input => input.model === "swift-model" && calls.length > 1 ? answer : "function solve(input) { return -42; }");
  const { runId } = await json("coding-evals", { ...evaluation, modelIds: ids, maxAttempts: 2 });
  const result = await done("coding-evals", runId);
  assert.equal(result.status, "completed");
  const [first, second] = result.models.map(m => m.report);
  assert.equal(first.firstPass, 0);
  assert.equal(first.bugfixRate, 1);
  assert.equal(second.bugfixRate, 0);
  assert.equal(first.passed, 1);
  assert.equal(first.attempts, 2);
  assert.equal(first.totalTokens, 20);
  assert.ok(Math.abs(first.costUsd - 0.000026) < 1e-10);
  assert.equal(second.passed, 0);
  assert.equal(second.costUsd, null);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(request => !request.tools?.length));
  await restart();
  const response = await request("coding-evals/" + runId + "/report");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition") ?? "", /attachment/);
  const report = await response.json() as any;
  assert.equal(report.runId, runId);
  assert.equal(report.models[0].report.passed, 1);
  assert.doesNotMatch(JSON.stringify(report), /function solve|private-proposal|return -42|messages|test strategy/);
  await restart(home);
  assert.deepEqual((await json("coding-evals")).runs, []);
  assert.equal((await request("coding-evals/" + runId + "/report")).status, 404);
});

for (const [path, body] of [["coding-evals", evaluation], ["team-board", plan]] as const) {
  test(path + " denies duplicate launches and revokes only the active run on cancellation", async t => {
    const { calls, setReply, json, request, done } = await fixture(t);
    let release!: () => void;
    const paused = new Promise<void>(r => { release = r; });
    setReply(async () => { await paused; return answer; });
    const { runId } = await json(path, body);
    try {
      for (let i = 0; i < 100 && !calls.length; i++) await new Promise(r => setTimeout(r, 10));
      assert.ok(calls.length > 0);
      assert.equal((await request(path, body)).status, 409);
      assert.equal((await request(path + "/" + runId, undefined, { "x-dev-agent-capability": "bad" }, "DELETE")).status, 403);
      if (path === "coding-evals") assert.equal((await request(path + "/" + runId + "/report")).status, 409);
      assert.equal((await request(path + "/" + runId, undefined, {}, "DELETE")).status, 200);
      const result = await done(path, runId);
      assert.equal(result.status, "cancelled");
      assert.equal(result.canCancel, false);
      assert.equal((await request(path + "/" + runId, undefined, {}, "DELETE")).status, 409);
    } finally { release(); }
  });
}

test("saved results cannot export injected fields, forged scores or a mismatched project", async t => {
  const { json, restart, done, home } = await fixture(t);
  const { runId } = await json("coding-evals", evaluation);
  await done("coding-evals", runId);
  const directory = join(home, ".dev-agent", "coding-evals");
  const [key] = await readdir(directory);
  const path = join(directory, key, runId + ".json");
  const record = JSON.parse(await readFile(path, "utf8"));
  record.run.prompt = "hidden-injection";
  record.run.models[0].report.results[0].code = "hidden-injection";
  record.run.models[0].report.passed = 999;
  await writeFile(path, JSON.stringify(record));
  await restart();
  const saved = (await json("coding-evals")).runs;
  assert.doesNotMatch(JSON.stringify(saved), /hidden-injection|"passed":999/);
  record.project = "other";
  await writeFile(path, JSON.stringify(record));
  await restart();
  assert.deepEqual((await json("coding-evals")).runs, []);
});

test("a blocked run never contacts a provider or creates an empty completed report", async t => {
  const { request, json, calls } = await fixture(t, { routing: { budget: { maxTokens: 0 } } });
  assert.equal((await request("coding-evals", evaluation)).status, 409);
  assert.equal((await request("team-board", plan)).status, 409);
  assert.deepEqual((await json("coding-evals")).runs, []);
  assert.equal(calls.length, 0);
});

test("blocked history storage keeps the result visible and reports that it was not saved", async t => {
  const { home, json, done, restart, setReply, request } = await fixture(t);
  await writeFile(join(home, ".dev-agent", "coding-evals"), "unrelated");
  await writeFile(join(home, ".dev-agent", "team-board"), "unrelated");
  const { runId } = await json("coding-evals", evaluation);
  const run = await done("coding-evals", runId);
  assert.equal(run.persisted, false);
  assert.equal(run.models[0].report.passed, 1);
  assert.equal((await request("coding-evals/" + runId + "/report")).status, 200);
  setReply(() => "Read-only analysis");
  const created = await json("team-board", plan);
  const team = await done("team-board", created.runId);
  assert.equal(team.persisted, false);
  assert.equal(team.completed, 3);
  await restart();
  assert.deepEqual((await json("team-board")).runs, []);
  assert.deepEqual((await json("coding-evals")).runs, []);
  assert.equal(await readFile(join(home, ".dev-agent", "team-board"), "utf8"), "unrelated");
});

test("a fast effort comparison preserves model identity, receipts and transport failures across restarts", async t => {
  const { home, calls, request, json, done, restart } = await fixture(t, { defaultModel: "qwen3:4b" });
  assert.equal((await request("coding-evals", { ...evaluation, effort: "other" })).status, 400);
  const { runId } = await json("coding-evals", { ...evaluation, effort: "fast" });
  const run = await done("coding-evals", runId);
  assert.equal(run.effort, "fast");
  assert.equal(calls[0].model, "qwen3:4b");
  assert.equal(calls[0].think, false);
  assert.equal(run.models[0].report.unjudged, 0);
  const directory = join(home, ".dev-agent", "coding-evals");
  const [key] = await readdir(directory);
  const path = join(directory, key, runId + ".json");
  const saved = JSON.parse(await readFile(path, "utf8"));
  Object.assign(saved.run.models[0].report.results[0], { reason: "provider-timeout", status: "failed", passedChecks: 0 });
  await writeFile(path, JSON.stringify(saved));
  await restart();
  const restored = await json("coding-evals/" + runId + "/report");
  assert.equal(restored.effort, "fast");
  assert.equal(restored.models[0].report.passed, 0);
  assert.equal(restored.models[0].report.unjudged, 1);
});

test("Desktop preserves the explicitly extended output limit for each model and after reload", async t => {
  const { calls, request, json, done, restart } = await fixture(t);
  assert.equal((await request("coding-evals", { ...evaluation, extendedOutput: "on" })).status, 400);
  assert.equal(calls.length, 0);
  const { runId } = await json("coding-evals", { ...evaluation, modelIds: ["default", "careful"], extendedOutput: true });
  const run = await done("coding-evals", runId);
  assert.equal(run.maxOutputTokens, 4096);
  assert.equal(run.timeoutMs, 300000);
  assert.deepEqual(calls.map(c => c.options.num_predict), [4096, 4096]);
  await restart();
  const report = await json("coding-evals/" + runId + "/report");
  assert.equal(report.maxOutputTokens, 4096);
  assert.equal(report.timeoutMs, 300000);
  assert.deepEqual(report.models.map(model => model.report.passed), [1, 1]);
});

test("a smaller remaining token budget cannot turn a clipped answer into an ordinary coding loss", async t => {
  const { calls, setReply, json, done, restart } = await fixture(t, { routing: { budget: { maxTokens: 13 } } });
  setReply(input => input.model === "swift-model" ? answer : "");
  const { runId } = await json("coding-evals", { ...evaluation, modelIds: ["default", "careful"], extendedOutput: true });
  const run = await done("coding-evals", runId);
  assert.deepEqual(calls.map(call => call.options.num_predict), [13, 3]);
  assert.equal(run.models[0].report.results[0].status, "passed");
  assert.equal(run.models[1].report.results[0].reason, "output-limit");
  assert.equal(run.models[1].report.unjudged, 1);
  await restart();
  const report = await json("coding-evals/" + runId + "/report");
  assert.equal(report.models[1].report.unjudged, 1);
});

test("Desktop repeats only a reviewed saved setup and exposes durable per-case changes without leaking answers", async t => {
  const { done, json, calls, setReply, request, restart, home } = await fixture(t);
  const first = await json("coding-evals", { ...evaluation, extendedOutput: true, effort: "deep" });
  const baseline = await done("coding-evals", first.runId);
  assert.match(baseline.repeatRevision, /^[a-f0-9]{64}$/u);
  const repeat = { repeatOf: first.runId, revision: baseline.repeatRevision, confirm: true };
  for (const invalid of [{ confirm: false }, { revision: undefined }, { modelIds: ["default"] }, { maxAttempts: 2 }]) {
    assert.equal((await request("coding-evals", { ...repeat, ...invalid })).status, 400);
  }
  assert.equal((await request("coding-evals", repeat, { origin: "https://elsewhere.invalid" })).status, 403);
  assert.equal((await request("coding-evals", { ...repeat, revision: "a".repeat(64) })).status, 409);
  assert.equal(calls.length, 1);
  setReply(() => "function solve(input){return 0;}");
  const { runId } = await json("coding-evals", repeat);
  const rerun = await done("coding-evals", runId);
  assert.equal(rerun.repeatOf, first.runId);
  assert.equal(rerun.effort, "deep");
  assert.equal(rerun.maxOutputTokens, 4096);
  assert.equal(rerun.comparison.baselineId, first.runId);
  assert.equal(rerun.comparison.summary.regressed, 1);
  assert.equal(rerun.comparison.models[0].cases[0].change, "regressed");
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(rerun), /function solve|127\.0\.0\.1/);
  const exported = await json("coding-evals/" + runId + "/report");
  assert.equal(exported.repeatOf, first.runId);
  assert.equal(exported.repeatRevision, undefined);
  assert.equal(exported.comparison, undefined);
  const query = "coding-evals?compare=" + first.runId + "," + runId;
  assert.deepEqual(await json(query), rerun.comparison);
  assert.equal((await request(query, undefined, { "x-dev-agent-capability": "wrong" })).status, 403);
  assert.equal((await request(query + "&other=1")).status, 400);
  assert.equal((await request("coding-evals?compare=" + runId + "," + runId)).status, 400);
  assert.equal((await request(query.replace(runId, "eval-10101010-1234-4321-8111-012345678901"))).status, 404);
  await restart();
  const history = await json("coding-evals");
  assert.deepEqual(history.runs.find(item => item.runId === runId).comparison, rerun.comparison);
  const directory = join(home, ".dev-agent", "coding-evals");
  const [key] = await readdir(directory);
  const path = join(directory, key, first.runId + ".json");
  const original = JSON.parse(await readFile(path, "utf8"));
  original.run.timeoutMs = 12345;
  await writeFile(path, JSON.stringify(original));
  const changed = await json(query);
  assert.deepEqual(changed.differences, ["timeoutMs"]);
  assert.equal(changed.summary, undefined);
  assert.equal((await request("coding-evals", repeat)).status, 409);
  assert.equal(calls.length, 2);
});

test("two simultaneous repeat commands cannot both claim the same Desktop execution slot", async t => {
  const { done, json, request, calls, setReply } = await fixture(t);
  const first = await json("coding-evals", evaluation);
  const baseline = await done("coding-evals", first.runId);
  const body = { confirm: true, repeatOf: first.runId, revision: baseline.repeatRevision };
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  setReply(async () => { await ready; return answer; });
  try {
    const responses = await Promise.all([request("coding-evals", body), request("coding-evals", body)]);
    assert.deepEqual(responses.map(res => res.status).sort(), [202, 409]);
    const run = await responses.find(res => res.status === 202)!.json() as any;
    finish();
    const final = await done("coding-evals", run.runId);
    assert.equal(final.comparison.summary.unchanged, 1);
    assert.equal(calls.length, 2);
  } finally { finish(); }
});

test("changing the configured model after the repeat was reviewed cannot silently run the old or new model", async t => {
  const { home, done, calls, request, json, restart } = await fixture(t);
  const first = await json("coding-evals", evaluation);
  const source = await done("coding-evals", first.runId);
  const repeat = { repeatOf: first.runId, revision: source.repeatRevision, confirm: true };
  await writeFile(join(home, ".dev-agent", "config.json"), JSON.stringify({
    defaultProvider: "ollama", defaultModel: "different-from-reviewed",
  }));
  assert.equal((await request("coding-evals", repeat)).status, 409);
  assert.equal(calls.length, 1);
  const other = join(home, "other");
  await mkdir(other);
  await restart(other);
  assert.equal((await request("coding-evals", repeat)).status, 409);
  assert.equal((await request("coding-evals?compare=" + first.runId + ",eval-01234567-1234-4123-8123-0123456789ab")).status, 404);
  assert.equal(calls.length, 1);
});
