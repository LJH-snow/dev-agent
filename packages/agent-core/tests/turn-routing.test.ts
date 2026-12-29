import assert from "node:assert/strict";
import test from "node:test";
import { AdaptiveModelProvider, ModelRoutingController, type ModelProvider } from "@dev-agent/model";
import {
  AgentLoop, AgentToolRegistry, createAgentContext, createMemoryEntry, InMemoryMemory,
  createCollaborativeExecution, planCollaborativeTasks, runCollaborativePlan,
  type CollaborationWorkspaceProvider,
} from "../dist/index.js";

function routing(chat: ModelProvider["chat"] = async () => ({ content: "done" })) {
  const routes: string[] = [];
  const calls: string[] = [];
  const create = (model: string): ModelProvider => ({
    id: "ollama", model,
    async chat(messages, options) {
      calls.push(model);
      return chat(messages, options);
    },
  });
  const provider = new AdaptiveModelProvider({
    controller: new ModelRoutingController(), initial: create("base"),
    profiles: { fast: "quick", balanced: "regular", deep: "expert" },
    resolveProfile: create, onRoute: route => { routes.push(route.profile); },
  });
  return { routes, calls, provider };
}

const workspaceProvider: CollaborationWorkspaceProvider = {
  async create(task) { return { id: task.id, path: "/workspace", mode: "changeset" }; },
  async inspect() { return { additions: 0, deletions: 0, changedFiles: [] }; },
  async dispose() {},
};

test("standalone agent turns select before untrusted references, history summaries and tool results", async () => {
  const tools = new AgentToolRegistry();
  tools.register({ name: "echo", description: "Echo", async execute() { return "security migration"; } });
  const memory = new InMemoryMemory();
  await memory.append(createMemoryEntry("user", "refactor the previous task"));
  let summaries = 0;
  let calls = 0;
  const route = routing(async messages => {
    if (messages.some(m => m.content.includes("Summarize the conversation excerpt"))) {
      summaries++;
      return { content: "summary" };
    }
    return ++calls === 1
      ? { content: "", toolCalls: [{ id: "test", name: "echo", input: {} }] }
      : { content: "done" };
  });
  const loop = new AgentLoop({
    model: route.provider, tools, maxTurns: 3, contextBudget: { maxChars: 12, summarize: true },
  });
  const result = await loop.run(createAgentContext("turn", memory), "hello", { userReference: "security migration" });
  assert.equal(result.state.status, "done");
  assert.ok(summaries > 0);
  assert.equal(calls, 2);
  assert.deepEqual(route.routes, ["quick"]);
  assert.ok(route.calls.every(name => name === "quick"));
});

test("a caller-owned outer turn survives an inner run and cannot pin later independent requests", async () => {
  const route = routing();
  const loop = new AgentLoop({ model: route.provider });
  const ctx = createAgentContext("nested", new InMemoryMemory());
  await route.provider.withTurn("hello", () => route.provider.withTurn("refactor", () =>
    loop.run(ctx, "security migration")));
  await loop.run(ctx, "refactor");
  assert.deepEqual(route.routes, ["quick", "expert"]);
  assert.deepEqual(route.calls, ["quick", "expert"]);
});

test("parallel collaborators and their synthesis keep the requested tier and isolated specialist models", async () => {
  const lead = routing(async () => ({ content: "complex migration" }));
  const specialist = routing(async () => ({ content: "security audit" }));
  const result = await runCollaborativePlan("hi", {
    model: lead.provider, workingDirectory: "/workspace", sessionId: "roles",
    roles: [
      { id: "a", instructions: "review" }, { id: "b", instructions: "test" },
      { id: "expert", instructions: "audit", model: specialist.provider },
    ],
  });
  assert.equal(result.roles.length, 3);
  assert.deepEqual(lead.routes, ["quick"]);
  assert.deepEqual(lead.calls, ["quick", "quick", "quick"]);
  assert.deepEqual(specialist.calls, ["quick"]);
});

test("execution handles keep the user tier while workers process planner text, retry and hand off results", async () => {
  let attempts = 0;
  const lead = routing(async () => {
    if (++attempts === 1) throw new Error("transient failure");
    return { content: "migration instructions" };
  });
  const specialist = routing();
  const handle = createCollaborativeExecution({
    model: lead.provider, prompt: "hi", workingDirectory: "/workspace", sessionId: "tasks", workspaceProvider,
    roleBindings: [{ id: "expert", instructions: "inspect", model: specialist.provider }],
    tasks: [
      { id: "check", title: "Check", instructions: "debug a race condition", maxAttempts: 2 },
      { id: "finish", title: "Finish", instructions: "refactor", dependsOn: ["check"] },
      { id: "read", role: "expert", title: "Read", instructions: "security audit" },
    ],
  });
  assert.equal((await handle.promise).status, "review");
  assert.deepEqual(lead.routes, ["quick"]);
  assert.deepEqual(lead.calls, ["quick", "quick", "quick"]);
  assert.deepEqual(specialist.calls, ["quick"]);
});

test("a graph using only explicitly bound models never resolves the default routing profile", async () => {
  const primary = routing();
  const specialist = routing();
  const handle = createCollaborativeExecution({
    model: primary.provider, prompt: "hello", workingDirectory: "/workspace", sessionId: "explicit", workspaceProvider,
    roleBindings: [{ id: "worker", instructions: "inspect", model: specialist.provider }],
    tasks: [{ id: "bound", role: "worker", title: "Read", instructions: "investigate security" }],
  });
  assert.equal((await handle.promise).status, "review");
  assert.deepEqual(primary.routes, []);
  assert.deepEqual(specialist.calls, ["quick"]);
});

test("the planner selects the tier using the original request before truncation", async () => {
  const route = routing();
  await planCollaborativeTasks("task ".repeat(5_000), { model: route.provider });
  assert.deepEqual(route.routes, ["expert"]);
});
