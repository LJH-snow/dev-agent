import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { validateConfigValue } from "../dist/config-validation.js";
import { evaluationHistory, type EvalRun } from "@dev-agent/agent-core";

const config = {
  defaultProvider: "ollama", defaultModel: "base-model",
  profiles: { tiny: { provider: "ollama", model: "tiny-model" }, large: { provider: "ollama", model: "large-model" } },
  routing: { profiles: { fast: "tiny", balanced: ["large", "tiny"], deep: "large" } },
  pricing: {
    "tiny-model": { inputPerMillion: 1, outputPerMillion: 2 },
    "large-model": { inputPerMillion: 10, outputPerMillion: 20 },
  },
};
test("configuration accepts multiple candidates and rejects invalid or undeclared profile lists", () => {
  assert.equal(validateConfigValue(config).valid, true);
  assert.equal(validateConfigValue({ ...config, routing: { ...config.routing, useEvaluations: true } }).valid, true);
  assert.equal(validateConfigValue({ ...config, routing: { ...config.routing, taskTiers: { feature: "fast" } } }).valid, true);
  for (const taskTiers of ["fast", [], null, { feature: "bogus" }, { refactor: "deep" }, { fake: "fast" }]) {
    assert.equal(validateConfigValue({ ...config, routing: { profiles: { fast: "tiny" }, taskTiers } }).valid, false);
  }
  for (const useEvaluations of ["true", 1, {}, null]) {
    assert.equal(validateConfigValue({ ...config, routing: { useEvaluations } }).valid, false);
  }
  for (const deep of [[], ["tiny", "tiny"], ["missing"], [" "], 15, Array(9).fill("tiny")]) {
    assert.equal(validateConfigValue({ ...config, routing: { profiles: { deep } } }).valid, false);
  }
});

test("once uses the selected provider, honors overrides, and sends approved memory only as transient user context", async t => {
  const home = await mkdtemp(join(tmpdir(), "dev-agent-routed-cli-"));
  const root = join(home, "workspace");
  await mkdir(root);
  const calls: any[] = [];
  const http = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    calls.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: { role: "assistant", content: "ok" }, done: true, prompt_eval_count: 10, eval_count: 5 }));
  });
  t.after(async () => {
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const configFile = join(home, "config.json");
  const projectMemory = join(home, "notes.json");
  const memory = join(home, "session.json");
  await writeFile(configFile, JSON.stringify(config));
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  async function request(prompt: string, ...args: string[]) {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "--config", configFile, "--no-stream", "--json", ...args, "--once", prompt], {
      cwd: root, env: { PATH: process.env.PATH, HOME: home, DEV_AGENT_PROJECT_MEMORY_FILE: projectMemory,
        DEV_AGENT_MEMORY_FILE: memory, OLLAMA_BASE_URL: "http://127.0.0.1:" + (http.address() as any).port },
    });
    return JSON.parse(stdout);
  }
  await request("Refactor ledger concurrency");
  assert.equal(calls[0].model, "large-model");
  const note = "Ledger concurrency uses the Meridian queue exclusively.";
  const { ProjectMemoryStore } = await import("../dist/project-memory.js");
  const savedHome = process.env.HOME;
  try {
    process.env.HOME = home;
    const store = new ProjectMemoryStore({ filePath: projectMemory, projectRoot: root });
    await store.add({ content: note, contextEnabled: true });
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  }
  await request("Explain the ledger");
  assert.equal(calls[1].model, "tiny-model");
  assert.ok(calls[1].messages.some(m => m.role === "user" && m.content.includes(note)));
  assert.ok(!(await readFile(memory, "utf8")).includes(note));
  await request("Refactor ledger concurrency", "--model", "override-model");
  assert.equal(calls[2].model, "override-model");
  await request("hello");
  assert.equal(calls[3].model, "tiny-model");
  assert.ok(!JSON.stringify(calls[3]).includes(note));
});

test("CLI resolves a saved head-to-head by concrete model, honors pins, and never dispatches extra evaluation calls", async t => {
  const home = await mkdtemp(join(tmpdir(), "cli-eval-routing-"));
  const project = join(home, "project");
  await mkdir(project);
  const configPath = join(home, "config.json");
  await writeFile(configPath, JSON.stringify({ ...config, routing: { ...config.routing, useEvaluations: true } }));
  const savedHome = process.env.HOME;
  const calls: any[] = [];
  const http = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    calls.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: { role: "assistant", content: "ok" }, done: true, prompt_eval_count: 3, eval_count: 2 }));
  });
  t.after(async () => {
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const runId = "eval-10000000-2222-4333-8444-555555555555";
  const now = new Date().toISOString();
  const caseIds = ["balanced-brackets", "group-expenses"];
  try {
    process.env.HOME = home;
    await evaluationHistory(project).save({
      runId, suite: "js-functions-v1", status: "completed", effort: "balanced", maxAttempts: 1, timeoutMs: 500,
      caseIds, startedAt: now, updatedAt: now, durationMs: 100,
      models: ["tiny-model", "large-model"].map((name, i) => ({
        id: i ? "old-alias" : "default", label: "ollama/" + name,
        report: { durationMs: 80, costUsd: 0, status: "completed", results: caseIds.map(id => ({
          id, category: "feature", attempts: 1, passedChecks: i ? 6 : 4, totalChecks: 6, regressions: 0,
          ...(i ? { status: "passed" } : { status: "failed", reason: "incorrect" }),
          durationMs: 40, promptTokens: 3, completionTokens: 2, totalTokens: 5, unknownUsage: 0,
        })) },
      })),
    } as unknown as EvalRun);
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  }
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  async function request(cwd: string, ...args: string[]) {
    const { stdout } = await promisify(execFile)(process.execPath,
      [cli, "--config", configPath, "--no-stream", "--json", ...args, "--once", "Implement search for private-order"], {
        cwd, env: { PATH: process.env.PATH, HOME: home, OLLAMA_BASE_URL: "http://127.0.0.1:" + (http.address() as any).port },
      });
    return JSON.parse(stdout).routing;
  }
  const inspect = async (...args: string[]) => promisify(execFile)(process.execPath,
    [cli, "--config", configPath, "--json", "--preview-route", "Implement search for private-order", ...args], {
      cwd: project, env: { PATH: process.env.PATH, HOME: home, OLLAMA_BASE_URL: "http://127.0.0.1:" + (http.address() as any).port },
    });
  const { stdout } = await inspect("--non-interactive");
  const preview = JSON.parse(stdout);
  assert.equal(preview.preview, true);
  assert.equal(preview.routing.model, "large-model");
  assert.equal(preview.routing.evaluation.comparisons[0].runId, runId);
  assert.doesNotMatch(stdout, /private-order|balanced-brackets|old-alias/);
  await assert.rejects(inspect("--once", "danger"));
  await assert.rejects(inspect("--reset-memory"));
  assert.deepEqual(await readdir(project), []);
  assert.deepEqual(await readdir(join(home, ".dev-agent")), ["coding-evals"]);
  assert.equal(calls.length, 0);
  const route = await request(project);
  assert.equal(route.reason, "evaluation");
  assert.equal(route.profile, "large");
  assert.equal(route.evaluation.comparisons[0].runId, runId);
  assert.doesNotMatch(JSON.stringify(route), /private-order|old-alias|\.dev-agent/);
  assert.equal(JSON.stringify(calls[0]).includes(runId), false);
  assert.doesNotMatch(JSON.stringify(calls[0]), /balanced-brackets|group-expenses|old-alias/);
  assert.equal((await request(project, "--profile", "tiny")).reason, "explicit");
  assert.equal((await request(home)).reason, "price");
  assert.deepEqual(calls.map(call => call.model), ["large-model", "tiny-model", "tiny-model"]);
});

test("manual routing never silently changes to an unmapped default model", async () => {
  const { ProfileSession, resolveModelSelection } = await import("@dev-agent/model");
  const settings = { ...config, routing: { mode: "manual", profiles: { fast: "tiny" } } };
  const session = new ProfileSession({ config: settings, initial: resolveModelSelection({ config: settings }), pinned: false,
    create: choice => ({ id: choice.provider, model: choice.model!, async chat() { return { content: choice.model! }; } }),
  });
  assert.equal(session.snapshot().mode, "fast");
  assert.equal(session.setMode("deep"), false);
  const result = await session.provider.chat([{ role: "user", content: "debug a race condition" }]);
  assert.equal(result.content, "tiny-model");
});
