import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import * as core from "../dist/index.js";
import type { ModelProvider } from "@dev-agent/model";

const pricing = { quick: { inputPerMillion: 1, outputPerMillion: 2, cachedInputPerMillion: 0.5 } };
const usage = { promptTokens: 10, completionTokens: 2, totalTokens: 12, cachedPromptTokens: 2 };
const model: ModelProvider = {
  id: "ollama", model: "quick:1b", async chat() { return { content: "PRIVATE response", usage }; },
};
const workspaceProvider: core.CollaborationWorkspaceProvider = {
  async create(task) { return { id: task.id, path: "/tmp/PRIVATE", mode: "worktree" }; },
  async inspect() { return { changedFiles: ["PRIVATE.ts"], additions: 1, deletions: 1 }; },
  async validate() { return { status: "passed", summary: "PRIVATE validation" }; },
  async dispose() {},
};

async function setup(t: TestContext) {
  const projectRoot = await mkdtemp(join(tmpdir(), "team-board-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const directory = join(projectRoot, "state");
  const store = new core.TeamBoardStore({ projectRoot, directory });
  const options: core.CollaborativeExecutionOptions = {
    model, prompt: "PRIVATE prompt", workingDirectory: projectRoot, sessionId: "private-session",
    tasks: [{ id: "private-id", role: "architect", instructions: "PRIVATE instruction", title: "PRIVATE title" }],
    workspaceProvider,
  };
  async function files() {
    const [key] = await readdir(directory);
    assert.match(key, /^[a-f0-9]{24}$/u);
    const base = join(directory, key);
    return (await readdir(base)).filter(name => name.endsWith(".json")).map(name => join(base, name));
  }
  return { projectRoot, directory, store, options, files };
}

test("a live DAG can be read by a fresh store, then reports task dependencies, actual costs and conflicts without payloads", async t => {
  const { projectRoot, directory, store, options, files } = await setup(t);
  const alias = join(projectRoot, "alias");
  await symlink(projectRoot, alias);
  const reader = new core.TeamBoardStore({ projectRoot: alias, directory });
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  const handle = core.createTrackedCollaborativeExecution({
    ...options,
    onEvent: event => { events.push(event.type); },
    model: { ...model, async chat() { started(); await gate; return { content: "PRIVATE response", usage }; } },
    tasks: [
      ...options.tasks,
      { id: "follow", role: "reviewer", instructions: "PRIVATE second", title: "PRIVATE", dependsOn: ["private-id"] },
    ],
    workspaceProvider: {
      ...workspaceProvider,
      async inspect(workspace) {
        return { changedFiles: ["PRIVATE.ts"], additions: 1, deletions: 0,
          conflicts: workspace.id === "follow" ? ["PRIVATE.ts"] : [] };
      },
    },
  }, { store, source: "cli", pricing });
  await ready;
  try {
    let live;
    for (let i = 0; i < 120; i++) {
      live = (await reader.list())[0];
      if (live?.tasks[0].status === "running") break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(live?.runId, handle.runId);
    assert.equal(live?.tasks[0].status, "running");
    assert.equal(live?.tasks[1].status, "queued");
    assert.deepEqual(live?.tasks[1].dependsOn, ["task-1"]);
  } finally { release(); }
  const result = await handle.promise;
  assert.equal(result.tasks[0].text, "PRIVATE response");
  assert.ok(events.includes("review.ready"));
  const [run] = await reader.list();
  assert.equal(run.status, "review");
  assert.equal(run.conflicts, 1);
  assert.equal(run.mergeable, false);
  assert.equal(run.completed, 2);
  assert.equal(run.finished, 2);
  assert.equal(run.tokens, 24);
  assert.equal(run.costUsd, 0.000026);
  assert.equal(run.tasks[1].validation, "passed");
  assert.equal(run.tasks[1].conflicts, 1);
  assert.equal(run.tasks[0].model, "quick:1b");
  assert.equal(run.tasks[0].tokens, 12);
  assert.equal(run.tasks[0].changedFiles, 1);
  assert.doesNotMatch(await readFile((await files())[0], "utf8"), /private|\/tmp|\.ts|instruction|summary/iu);
  assert.deepEqual(await new core.TeamBoardStore({ projectRoot: directory, directory }).list(), []);
});

test("retry accounting includes earlier billed attempts, merge conflicts and incomplete per-role billing", async t => {
  const { store, options, files } = await setup(t);
  let inspections = 0;
  const handle = core.createTrackedCollaborativeExecution({
    ...options,
    workspaceProvider: {
      ...workspaceProvider,
      async inspect(workspace, opts) {
        if (++inspections === 1) throw new Error("PRIVATE failure");
        return workspaceProvider.inspect(workspace, opts);
      },
    },
  }, { store, source: "cli", pricing });
  await handle.promise;
  assert.equal(handle.snapshot().tasks[0].attempts, 2);
  assert.equal(handle.snapshot().tokens, 24);
  assert.equal(handle.snapshot().mergeable, true);
  await handle.recordMerge({ status: "conflict", summary: "PRIVATE merge", conflicts: ["PRIVATE.overlay"] });
  const [run] = await store.list();
  assert.equal(run.merge, "conflict");
  assert.equal(run.conflicts, 1);
  assert.equal(run.mergeable, false);
  const other = core.createTrackedCollaborativeExecution({
    ...options, roleBindings: [{
      id: "architect", instructions: "PRIVATE", model: {
        id: "openai", model: "ghp_abcdefghijklmno", async chat() { return { content: "PRIVATE" }; },
      },
    }],
  }, { store, source: "desktop", pricing });
  await other.promise;
  const unknown = other.snapshot();
  assert.equal(unknown.tasks[0].provider, "openai");
  assert.equal(unknown.tasks[0].model, "[redacted]");
  assert.equal(unknown.tokens, null);
  assert.equal(unknown.costUsd, null);
  for (const file of await files()) assert.doesNotMatch(await readFile(file, "utf8"), /private|ghp_/iu);
});

test("cancellations, failed dependencies and storage faults do not change execution behavior", async t => {
  const { projectRoot, options, store } = await setup(t);
  const failed = core.createTrackedCollaborativeExecution({
    ...options, tasks: [
      { ...options.tasks[0], maxAttempts: 1 },
      { id: "b", title: "PRIVATE", instructions: "PRIVATE", dependsOn: ["private-id"] },
    ],
    model: { ...model, async chat() { throw new Error("PRIVATE failure"); } },
  }, { store, source: "desktop" });
  assert.equal((await failed.promise).status, "failed");
  const [record] = await store.list();
  assert.deepEqual(record.tasks.map(task => task.status), ["failed", "blocked"]);
  assert.equal(record.finished, 2);
  const cancelled = core.createTrackedCollaborativeExecution(options, { store, source: "desktop" });
  cancelled.cancel("PRIVATE reason");
  await cancelled.promise;
  assert.equal(cancelled.snapshot().status, "cancelled");
  assert.equal(cancelled.snapshot().tasks[0].status, "cancelled");
  const blocked = join(projectRoot, "not-dir");
  await writeFile(blocked, "file");
  const badStore = new core.TeamBoardStore({ projectRoot, directory: blocked });
  const ok = core.createTrackedCollaborativeExecution(options, { store: badStore, source: "cli" });
  assert.equal((await ok.promise).status, "review");
  assert.deepEqual(await badStore.list(), []);
});

test("the reader distrusts old, corrupt and oversized files, and caps finished history per project", async t => {
  const { options, store, files } = await setup(t);
  for (let i = 0; i < 22; i++) {
    await core.createTrackedCollaborativeExecution(options, { store, source: "cli" }).promise;
  }
  const all = await files();
  assert.equal(all.length, 20);
  assert.equal((await store.list()).length, 20);
  const row = JSON.parse(await readFile(all[0], "utf8"));
  const old = new Date(Date.now() - 3600_000).toISOString();
  Object.assign(row.run, { status: "running", startedAt: old, updatedAt: old, mergeable: false, error: "PRIVATE" });
  Object.assign(row.run.tasks[0], { status: "running", model: "x".repeat(250), title: "PRIVATE" });
  await writeFile(all[0], JSON.stringify(row));
  await writeFile(all[1], "{");
  await writeFile(all[2], "x".repeat(100_000));
  const result = await store.list();
  assert.equal(result.length, 18);
  const expired = result.find(r => r.runId === row.run.runId);
  assert.equal(expired.status, "interrupted");
  assert.equal(expired.tasks[0].status, "interrupted");
  assert.equal(expired.tasks[0].model, "[redacted]");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test("read-only collaboration provides no tool schemas, proposes analysis only, and never becomes mergeable", async () => {
  const tools = new core.AgentToolRegistry();
  tools.register({ name: "echo", description: "Echo", async execute() { throw new Error("must not be called"); } });
  let taskPrompt = "";
  let toolSchemas: unknown;
  const result = await core.createCollaborativeExecution({
    model: { ...model, async chat(messages, opts) {
      taskPrompt = messages.find(message => message.role === "user").content;
      toolSchemas = opts.tools;
      return { content: "report" };
    } },
    tools, readOnlyPlan: true, prompt: "Review this", tasks: [{ id: "one", title: "Review", instructions: "Analyze" }],
    workspaceProvider, workingDirectory: "/workspace", sessionId: "read-only",
  }).promise;
  assert.equal(result.status, "review");
  assert.equal(result.review.mergeable, false);
  assert.equal(toolSchemas, undefined);
  assert.match(taskPrompt, /read-only/iu);
  assert.doesNotMatch(taskPrompt, /Make the requested changes/iu);
});

test("generic run storage revalidates writes and rejects path traversal, linked directories and oversized payloads", async t => {
  const { projectRoot, directory } = await setup(t);
  const options = {
    projectRoot, directory, pattern: /.*/u,
    decode: (value: unknown, id: string) => {
      const raw = value as { runId: string; updatedAt: string; status: string };
      return raw.runId === id ? { runId: id, updatedAt: raw.updatedAt, status: raw.status } : undefined;
    },
  };
  const store = new core.ProjectRunStore(options);
  const run = { runId: "eval-1", updatedAt: new Date().toISOString(), status: "done" };
  const payload = { ...run, error: "PRIVATE" };
  await store.save(payload);
  assert.deepEqual(await store.list(), [run]);
  await assert.rejects(store.save({ ...run, runId: "../other" }), /run storage/i);
  await assert.rejects(store.save({ ...run, status: "x".repeat(70_000) }), /run storage/i);
  const redirected = join(projectRoot, "PRIVATE-symlink");
  const target = join(projectRoot, "other");
  await mkdir(target);
  await symlink(target, redirected);
  const linked = new core.ProjectRunStore({ ...options, directory: redirected });
  await assert.rejects(linked.save(run), (error: Error) => !error.message.includes(projectRoot) && !error.message.includes("PRIVATE"));
  assert.deepEqual(await readdir(target), []);
});

test("normalized task IDs retain links to worker usage and dependency aliases", async t => {
  const { store, options } = await setup(t);
  const handle = core.createTrackedCollaborativeExecution({
    ...options, tasks: [
      { id: " A ", title: "One", instructions: "plan" },
      { id: "B", title: "Two", instructions: "review", dependsOn: ["A"] },
    ],
  }, { store, source: "desktop" });
  await handle.promise;
  assert.equal(handle.snapshot().tokens, 24);
  assert.deepEqual(handle.snapshot().tasks[1].dependsOn, ["task-1"]);
});

test("a failed call after a billed tool round keeps incomplete usage unknown", async t => {
  const { store, options } = await setup(t);
  const tools = new core.AgentToolRegistry();
  tools.register({ name: "echo", description: "Echo", async execute() { return "ok"; } });
  let requests = 0;
  const run = core.createTrackedCollaborativeExecution({
    ...options, tools, tasks: [{ ...options.tasks[0], maxAttempts: 1 }],
    model: { ...model, async chat() {
      if (++requests > 1) throw new Error("PRIVATE lost response");
      return { content: "", toolCalls: [{ id: "call", name: "echo", input: {} }], usage };
    } },
  }, { store, source: "cli", pricing });
  assert.equal((await run.promise).status, "failed");
  assert.equal(requests, 2);
  assert.equal(run.snapshot().tokens, null);
  assert.equal(run.snapshot().costUsd, null);
});

test("reading a completed in-memory run does not keep changing its completion timestamp", async t => {
  const { store, options } = await setup(t);
  const handle = core.createTrackedCollaborativeExecution(options, { store, source: "cli" });
  await handle.promise;
  const finished = handle.snapshot();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(handle.snapshot().updatedAt, finished.updatedAt);
});
