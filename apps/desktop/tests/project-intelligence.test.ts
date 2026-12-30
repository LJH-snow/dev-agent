import "../../../scripts/isolated-test-home.mjs";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createDesktopServer } from "../dist/server.js";

const token = "project-features-test";
const config = {
  defaultProvider: "ollama", defaultModel: "local-default",
  profiles: {
    swift: { provider: "ollama", model: "swift-model" },
    careful: { provider: "ollama", model: "careful-model" },
    other: { provider: "ollama", model: "other-model" },
  },
  routing: { profiles: { fast: "swift", balanced: ["other", "swift"], deep: "careful" } },
  pricing: {
    "swift-model": { inputPerMillion: 1, outputPerMillion: 2 },
    "other-model": { inputPerMillion: 5, outputPerMillion: 8 },
    "careful-model": { inputPerMillion: 10, outputPerMillion: 12 },
  },
};
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as any).port;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
async function fixture(t: TestContext, settings: object = config) {
  const home = await mkdtemp(join(tmpdir(), "dev-agent-intelligence-"));
  const root = join(home, "repo");
  await mkdir(root);
  await mkdir(join(home, ".dev-agent"));
  await writeFile(join(home, ".dev-agent", "config.json"), JSON.stringify(settings));
  const requests: any[] = [];
  const model = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.end(JSON.stringify({ message: { role: "assistant", content: "Done" }, done: true,
      prompt_eval_count: 5, eval_count: 2 }) + "\n");
  });
  const previous = { ...process.env };
  const keys = Object.keys(previous).filter(key => key.startsWith("DEV_AGENT_"));
  for (const key of keys) delete process.env[key];
  process.env.HOME = home;
  process.env.OLLAMA_BASE_URL = await listen(model);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-q", "-b", "main");
  await writeFile(join(root, "AGENTS.md"), "# Coding conventions\n- Always use Vitest for checkout integration tests.\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  let server: Server;
  let base = "";
  async function restart(path = root) {
    if (server) await close(server);
    server = createDesktopServer({ workspaceRoot: path, capabilityToken: token });
    base = await listen(server);
  }
  t.after(async () => {
    if (server) await close(server);
    await close(model);
    for (const key of [...keys, "HOME", "OLLAMA_BASE_URL", "DEV_AGENT_MODEL"]) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(home, { force: true, recursive: true });
  });
  await restart();
  const request = (path: string, data?: unknown, headers = {}) => fetch(base + "/api/" + path, {
    method: data ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-dev-agent-capability": token, ...headers },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  const json = async (path: string, data?: unknown) => {
    const res = await request(path, data);
    assert.ok(res.ok, path + " " + res.status);
    return await res.json() as any;
  };
  const chat = async (sessionId: string, message: string) => {
    const res = await request("chat", { sessionId, message });
    assert.ok(res.ok);
    return res.text();
  };
  return { home, root, requests, restart, request, json, chat };
}

test("memory and routing reads are capability gated and never accept a foreign origin", async t => {
  const { request, requests } = await fixture(t);
  for (const path of ["project-memory", "model-routing?sessionId=desktop-default"]) {
    assert.equal((await request(path, undefined, { origin: "https://foreign.invalid" })).status, 403);
    assert.equal((await request(path, undefined, { "x-dev-agent-capability": "invalid" })).status, 403);
  }
  assert.equal((await request("project-memory", { action: "add", content: "test" })).status, 400);
  assert.equal((await request("project-memory", { action: "accept", id: "suggestion-000000000000", confirm: true, recall: true })).status, 409);
  assert.equal((await request("model-routing", { sessionId: "desktop-default", mode: "fast", provider: "other" })).status, 400);
  assert.equal(requests.length, 0);
});

test("approved project notes survive restart, travel to isolated tasks, and can be disabled or forgotten", async t => {
  const { request, json, chat, requests, home, root, restart } = await fixture(t);
  const source = "All invoice reconciliation uses the Meridian ledger.";
  const added = await json("project-memory", { action: "add", content: source, confirm: true, recall: true });
  const id = added.records[0].id;
  assert.equal(added.records[0].recall, true);
  await restart();
  const task = await json("workspaces", {});
  await chat(task.sessionId, "Explain invoice reconciliation");
  const call = requests.at(-1);
  assert.ok(call.messages.some(m => m.role === "user" && m.content.includes(source)));
  assert.ok(!call.messages.some(m => m.role === "system" && m.content.includes(source)));
  assert.deepEqual((await json("model-routing?sessionId=" + task.sessionId)).recalledIds, [id]);
  assert.ok(!(await readFile(join(home, ".dev-agent", "sessions", task.sessionId + ".json"), "utf8")).includes(source));
  const other = join(home, "other");
  await mkdir(other);
  await restart(other);
  assert.deepEqual((await json("project-memory")).records, []);
  await chat("new", "Explain invoice reconciliation");
  assert.ok(!JSON.stringify(requests.at(-1)).includes(source));
  await restart(root);
  const revision = added.records[0].revision;
  const disabled = await json("project-memory", { action: "recall", id, recall: false, confirm: true, revision });
  assert.equal((await request("project-memory", { action: "recall", id, recall: true, confirm: true, revision })).status, 409);
  await chat("next", "Explain invoice reconciliation");
  assert.ok(!JSON.stringify(requests.at(-1)).includes(source));
  assert.equal((await request("project-memory", { action: "forget", id, confirm: false })).status, 400);
  await json("project-memory", { action: "forget", id, confirm: true, revision: disabled.records[0].revision });
  assert.deepEqual((await json("project-memory")).records, []);
});

test("editing a project note requires the current revision and resets recall unless reconfirmed", async t => {
  const { request, json } = await fixture(t);
  const added = await json("project-memory", { action: "add", content: "Old invoice policy", confirm: true, recall: true });
  const id = added.records[0].id;
  const revision = added.records[0].revision;
  assert.equal((await request("project-memory", { action: "edit", id, revision, content: "New policy", confirm: true })).status, 400);
  assert.equal((await request("project-memory", { action: "edit", id, revision, content: "New policy", confirm: true, recall: false, extra: true })).status, 400);
  assert.equal((await request("project-memory", { action: "edit", id, revision: "old", content: "New policy", confirm: true, recall: false })).status, 409);
  const edited = await json("project-memory", { action: "edit", id, revision, content: "New invoice policy", confirm: true, recall: false });
  assert.equal(edited.records[0].id, id);
  assert.equal(edited.records[0].content, "New invoice policy");
  assert.equal(edited.records[0].recall, false);
  assert.equal((await request("project-memory", { action: "edit", id, revision, content: "Stale policy", confirm: true, recall: false })).status, 409);
  const reconfirmed = await json("project-memory", {
    action: "edit", id, revision: edited.records[0].revision, content: "Newer invoice policy", confirm: true, recall: true,
  });
  assert.equal(reconfirmed.records[0].recall, true);
  assert.equal(reconfirmed.records[0].content, "Newer invoice policy");
});

test("project extraction is offline and cannot save an edited or unconfirmed candidate", async t => {
  const { request, json, requests } = await fixture(t);
  const preview = await json("project-memory?suggest=1");
  const candidate = preview.suggestions.find(item => item.content.includes("Vitest"));
  assert.ok(candidate);
  assert.deepEqual(preview.records, []);
  assert.equal((await request("project-memory", { action: "accept", id: candidate.id, recall: true })).status, 400);
  assert.equal((await request("project-memory", { action: "accept", id: candidate.id, content: "other", confirm: true, recall: true })).status, 400);
  const result = await json("project-memory", { action: "accept", id: candidate.id, confirm: true, recall: true });
  assert.equal(result.records[0].content, candidate.content);
  assert.match(result.records[0].source, /AGENTS.md/);
  assert.equal(requests.length, 0);
});

test("Desktop dispatches real streaming calls by tier, price and manual policy while keeping sessions independent", async t => {
  const { request, chat, json, requests, restart } = await fixture(t);
  const sessionId = "desktop-default";
  assert.equal((await json("model-routing?sessionId=" + sessionId)).configured, true);
  assert.equal(requests.length, 0);
  await chat(sessionId, "你好");
  await chat(sessionId, "Refactor this module for concurrency");
  await chat(sessionId, "Explain invoice entries");
  assert.deepEqual(requests.map(r => r.model), ["swift-model", "careful-model", "swift-model"]);
  const status = await json("model-routing?sessionId=" + sessionId);
  assert.equal(status.last.profile, "swift");
  assert.equal(status.last.tier, "balanced");
  assert.equal(status.budget.tokens, 21);
  assert.ok(Math.abs(status.budget.estimatedCostUsd - 0.000092) < 1e-12);
  const listing = await json("sessions");
  assert.equal(listing.sessions.find(item => item.sessionId === sessionId).cost, status.budget.estimatedCostUsd);
  assert.equal(status.budget.requests, 3);
  assert.ok(status.history.some(entry => entry.profile === "careful" && entry.successes === 1));
  assert.ok(!JSON.stringify(status).includes("invoice"));
  await json("model-routing", { sessionId, mode: "deep" });
  await chat(sessionId, "hi");
  await chat("another", "hi");
  assert.deepEqual(requests.slice(-2).map(r => r.model), ["careful-model", "swift-model"]);
  await json("model-routing", { sessionId, mode: "auto" });
  await chat(sessionId, "hi");
  assert.equal(requests.at(-1).model, "swift-model");
  process.env.DEV_AGENT_MODEL = "pinned";
  await restart();
  const restored = await json("sessions");
  assert.equal(restored.sessions.find(item => item.sessionId === "another").cost, undefined);
  assert.equal((await request("model-routing", { sessionId, mode: "fast" })).status, 409);
  await chat(sessionId, "hi");
  assert.equal(requests.at(-1).model, "pinned");
});

test("preview resolves a draft through the same session without any dispatch, state or memory writes", async t => {
  const { requests, request, json, chat } = await fixture(t);
  const sessionId = "desktop-default";
  const endpoint = "model-routing?sessionId=" + sessionId;
  const draft = { sessionId, preview: "Refactor the private-ledger domain" };
  const result = await json("model-routing", draft);
  assert.equal(result.preview, true);
  assert.equal(result.routing.model, "careful-model");
  assert.ok(result.routing.estimatedRequestCostUsd > 0);
  assert.doesNotMatch(JSON.stringify(result), /private-ledger/);
  const state = await json(endpoint);
  assert.equal(state.last, undefined);
  assert.equal(state.budget.requests, 0);
  assert.deepEqual(state.history, []);
  for (const body of [{ preview: "" }, { preview: {} }, { preview: "x".repeat(65537) }, { mode: "auto" }, { useEvaluations: true }]) {
    assert.equal((await request("model-routing", { ...draft, ...body })).status, 400);
  }
  assert.equal((await request("model-routing", draft, { "x-dev-agent-capability": "wrong" })).status, 403);
  assert.equal(requests.length, 0);
  await chat(sessionId, draft.preview);
  assert.equal(requests[0].model, result.routing.model);
  const previous = (await json(endpoint)).last;
  await json("model-routing", { sessionId, preview: "hi" });
  assert.deepEqual((await json(endpoint)).last, previous);
  assert.equal(requests.length, 1);
});

test("Desktop routing honors a zero budget before contacting the selected model", async t => {
  const { chat, requests } = await fixture(t, { ...config, routing: { ...config.routing, budget: { maxTokens: 0 } } });
  const events = await chat("desktop-default", "hello");
  assert.match(events, /budget/i);
  assert.equal(requests.length, 0);
});

test("worktree previews use the parent comparison while a different project stays isolated", async t => {
  const { root, home, json, requests, restart } = await fixture(t, {
    ...config, routing: { ...config.routing, useEvaluations: true },
  });
  const { evaluationHistory, startEvaluation } = await import("../dist/evaluation-runs.js");
  const models = ["swift-model", "other-model"].map((model, i) => ({
    id: "name" + i, label: "ollama/" + model,
    provider: {
      model, id: "ollama" as const, async chat(messages: readonly { content: string }[]) {
        if (!i) return { content: "function solve(input){return 0;}" };
        const content = messages[0].content.includes("merge-ranges")
          ? "function solve(input){const s=new Set();for(const [a,b] of input)for(let n=a;n<=b;n++)s.add(n);return s.size;}"
          : "function solve(input){return Math.round(input.items.reduce((n,x)=>n+x.price*x.quantity,0)*(100-input.discountPercent)/100);}";
        return { content };
      },
    },
  }));
  const { run, saved } = await startEvaluation(evaluationHistory(root), { models, serial: true }, ["merge-ranges", "cart-total"], 1).promise;
  assert.equal(saved, true);
  const workspace = await json("workspaces", {});
  const preview = (sessionId: string) => json("model-routing", { sessionId, preview: "Fix checkout totals" });
  for (const sessionId of ["desktop-default", workspace.sessionId]) {
    const { routing } = await preview(sessionId);
    assert.equal(routing.model, "other-model");
    assert.equal(routing.evaluation.comparisons[0].runId, run.runId);
  }
  const other = join(home, "clean");
  await mkdir(other);
  await restart(other);
  const { routing } = await preview("desktop-default");
  assert.equal(routing.evaluation.status, "insufficient");
  assert.equal(routing.model, "swift-model");
  assert.equal(requests.length, 0);
});
