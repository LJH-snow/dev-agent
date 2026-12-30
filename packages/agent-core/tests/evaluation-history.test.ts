import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { evaluationHistory, projectEvaluationReader, validEvalModelLabel, type EvalRun } from "../dist/index.js";

const day = 86_400_000;
function result(id: string, reason?: string) {
  const passed = !reason;
  return {
    id, category: "bugfix", attempts: 1, reason, status: passed ? "passed" : "failed", durationMs: 40,
    promptTokens: 12, completionTokens: 8, totalTokens: 20, unknownUsage: 0, regressions: 0,
    passedChecks: passed ? 6 : reason === "incorrect" ? 4 : 0, totalChecks: 6,
  };
}

function run(age = 1000) {
  const ids = ["merge-ranges", "cart-total"];
  return {
    suite: "js-functions-v1", runId: "eval-" + randomUUID(), status: "completed",
    startedAt: new Date(Date.now() - age - 500).toISOString(), updatedAt: new Date(Date.now() - age).toISOString(),
    effort: "balanced", maxAttempts: 2, durationMs: 500, timeoutMs: 10000, caseIds: ids,
    models: ["one", "two"].map((model, n) => ({
      id: n ? "alias" : "default", label: "ollama/" + model,
      report: { durationMs: 100, status: "completed", costUsd: 0, passed: n ? 0 : 2,
        results: ids.map(id => result(id, n ? undefined : "incorrect")) },
    })),
  } as unknown as EvalRun;
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "dev-agent-evidence-"));
  const previous = process.env.HOME;
  process.env.HOME = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  const project = join(root, "project");
  await mkdir(project);
  const store = evaluationHistory(project);
  const read = projectEvaluationReader(project);
  return { root, read, store };
}

test("the reader uses validated case outcomes and binds them to the exact root, category, effort and provider/model pair", async t => {
  const { root, read, store } = await fixture(t);
  assert.deepEqual(await read("bugfix", "balanced"), []);
  const saved = run();
  await store.save(saved);
  const expected = [{
    runId: saved.runId, updatedAt: saved.updatedAt, total: 2,
    left: { label: "ollama/one", passed: 0 }, right: { label: "ollama/two", passed: 2 },
  }];
  assert.deepEqual(await read("bugfix", "balanced"), expected);
  assert.deepEqual(await read("feature", "balanced"), []);
  assert.deepEqual(await read("bugfix", "deep"), []);
  assert.deepEqual(await projectEvaluationReader(root)("bugfix", "balanced"), []);
  const dir = join(root, ".dev-agent", "coding-evals");
  const path = join(dir, (await readdir(dir))[0], saved.runId + ".json");
  const json = JSON.parse(await readFile(path, "utf8"));
  json.run.models[0].report.passed = 2;
  json.run.models[0].report.successRate = 1;
  json.run.models[0].report.rawPrompt = "not-for-routing";
  await writeFile(path, JSON.stringify(json));
  assert.deepEqual(await read("bugfix", "balanced"), expected);
  json.run.models[0].report.results[0].category = "feature";
  await writeFile(path, JSON.stringify(json));
  assert.deepEqual(await read("bugfix", "balanced"), []);
});

test("skip cancelled, expired, future, partial and single-model runs, including repeated single-case attempts", async t => {
  const { read, store } = await fixture(t);
  await store.save(run(day * 31));
  await store.save(run(-day));
  await store.save({ ...run(), status: "cancelled" });
  await store.save({ ...run(), status: "failed" });
  const solo = run();
  await store.save({ ...solo, models: solo.models.slice(0, 1) });
  for (let i = 0; i < 3; i++) {
    const partial = run();
    partial.models.forEach(m => { m.report = { ...m.report, results: m.report.results.slice(0, 1) }; });
    await store.save({ ...partial, caseIds: partial.caseIds.slice(0, 1) });
  }
  assert.deepEqual(await read("bugfix", "balanced"), []);
});

test("a transport interruption or missing sandbox on either side is never a coding loss, even on retry", async t => {
  const { read, store } = await fixture(t);
  await store.save(run(60_000));
  let age = 40_000;
  for (const reason of ["provider-timeout", "provider-error", "sandbox-unavailable", "retryFailure"]) {
    const record = run(age -= 5000);
    const first = record.models[0].report.results[0];
    if (reason === "retryFailure") Object.assign(first, { attempts: 2, retryFailure: "provider-timeout" });
    else Object.assign(first, result(first.id, reason));
    await store.save(record);
    const [latest] = await read("bugfix", "balanced");
    assert.equal(latest.runId, record.runId);
    assert.equal(latest.left.passed, null);
    assert.equal(latest.right.passed, 2);
  }
  const runtime = run(1000);
  Object.assign(runtime.models[0].report.results[0], result("merge-ranges", "execution-timeout"));
  await store.save(runtime);
  assert.equal((await read("bugfix", "balanced"))[0].left.passed, 0);
});

test("reconstruct a one-attempt output limit from older receipts without inferring it from summed retries", async t => {
  const { read, store } = await fixture(t);
  const record = run(5000);
  const receipt = { completionTokens: 1536, totalTokens: 1548 };
  Object.assign(record.models[0].report.results[0], result("merge-ranges", "invalid-response"), receipt);
  await store.save(record);
  assert.equal((await store.list())[0].models[0].report.unjudged, 1);
  const [limited] = await read("bugfix", "balanced");
  assert.equal(limited.left.passed, null);
  assert.equal(limited.outputLimited, true);
  const retry = run();
  Object.assign(retry.models[0].report.results[0], result("merge-ranges", "invalid-response"), receipt, { attempts: 2 });
  await store.save(retry);
  assert.equal((await read("bugfix", "balanced"))[0].left.passed, 0);
});

test("model labels reject path-like and credential-bearing values while keeping provider/model labels", () => {
  for (const label of ["ollama/qwen3:4b", "openai/gpt-5", "anthropic/claude-sonnet-4"]) {
    assert.equal(validEvalModelLabel(label), true, label);
  }
  for (const label of [
    "ollama//home/alice/.ssh/id_rsa", "ollama/home/alice/key", "ollama/Users/alice/key",
    "C:/secret/key", "ollama/a..b", "ollama/sk-secret-token-value",
  ]) {
    assert.equal(validEvalModelLabel(label), false, label);
  }
});

test("a stored receipt whose total undercounts prompt and completion is rejected on read", async t => {
  const { root, store } = await fixture(t);
  const saved = run();
  await store.save(saved);
  const dir = join(root, ".dev-agent", "coding-evals");
  const path = join(dir, (await readdir(dir))[0], saved.runId + ".json");
  const json = JSON.parse(await readFile(path, "utf8"));
  json.run.models[0].report.results[0].totalTokens = 1;
  await writeFile(path, JSON.stringify(json));
  assert.deepEqual(await store.list(), []);
});
