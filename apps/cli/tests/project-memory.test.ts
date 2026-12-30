import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  executeProjectMemoryCommand,
  parseProjectMemoryCommand,
  ProjectMemoryStore,
  type ProjectMemoryRecord,
} from "../dist/project-memory.js";

const base = { cwd: "/workspace/project" };

test("parses bounded memory commands and slash aliases", () => {
  assert.deepEqual(parseProjectMemoryCommand(":memory"), { kind: "list" });
  assert.deepEqual(
    parseProjectMemoryCommand('/memory add --source "team docs" --confidence high "Use pnpm test"'),
    {
      kind: "add",
      content: "Use pnpm test",
      source: "team docs",
      confidence: "high",
    },
  );
  assert.deepEqual(parseProjectMemoryCommand(":memory search " + '"pnpm"'), {
    kind: "search",
    query: "pnpm",
  });
  assert.deepEqual(parseProjectMemoryCommand(":memory forget memory-1234"), {
    kind: "forget",
    id: "memory-1234",
  });
  assert.deepEqual(
    parseProjectMemoryCommand('/memory edit memory-1234 --source "team docs" --confidence high --category convention --context "Use pnpm test"'),
    {
      kind: "edit",
      id: "memory-1234",
      content: "Use pnpm test",
      source: "team docs",
      confidence: "high",
      category: "convention",
      contextEnabled: true,
    },
  );
  assert.equal(parseProjectMemoryCommand(":memory edit memory-1234 --confidence extreme note"), undefined);
  assert.equal(parseProjectMemoryCommand(":memory edit memory-1234 --category unknown note"), undefined);
  assert.equal(parseProjectMemoryCommand(":memory edit ../outside note"), undefined);
  assert.equal(parseProjectMemoryCommand(":memory edit memory-1234"), undefined);
  assert.equal(parseProjectMemoryCommand(":memory add --confidence extreme note"), undefined);
  assert.equal(parseProjectMemoryCommand(":memory forget ../outside"), undefined);
});

test("persists project memory with source, confidence, time, and bounded search", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dev-agent-project-memory-"));
  const filePath = join(directory, "project-memory.json");
  try {
    const store = new ProjectMemoryStore({ filePath });
    const record = await store.add({
      content: "Run the focused CLI tests before the full suite.",
      source: "user",
      confidence: "high",
    });
    assert.match(record.id, /^memory-[a-f0-9]{8}$/);
    assert.equal(record.source, "user");
    assert.equal(record.confidence, "high");
    assert.ok(record.createdAt.length > 10);
    assert.deepEqual(await store.search("focused cli"), [record]);

    const reloaded = new ProjectMemoryStore({ filePath });
    assert.deepEqual(await reloaded.list(), [record]);
    assert.deepEqual(await reloaded.search("missing"), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("add and forget require confirmation and never mutate on denial", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dev-agent-project-memory-command-"));
  try {
    const store = new ProjectMemoryStore({ filePath: join(directory, "memory.json") });
    const prompts: string[] = [];
    const denied = await executeProjectMemoryCommand(":memory add note", {
      ...base,
      store,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    assert.equal(denied.ok, false);
    assert.equal((await store.list()).length, 0);
    assert.match(prompts[0] ?? "", /save/i);

    const added = await executeProjectMemoryCommand(":memory add --source docs note", {
      ...base,
      store,
      confirm: async () => true,
    });
    assert.equal(added.ok, true);
    const record = (await store.list())[0] as ProjectMemoryRecord;

    const forgetPrompt: string[] = [];
    const forgot = await executeProjectMemoryCommand(`:memory forget ${record.id}`, {
      ...base,
      store,
      confirm: async (prompt) => {
        forgetPrompt.push(prompt);
        return true;
      },
    });
    assert.equal(forgot.ok, true);
    assert.match(forgetPrompt[0] ?? "", /forget/i);
    assert.deepEqual(await store.list(), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("search and list are read-only and format without absolute paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dev-agent-project-memory-view-"));
  try {
    const store = new ProjectMemoryStore({ filePath: join(directory, "memory.json") });
    await store.add({ content: "Keep generated files out of commits", source: "review", confidence: "medium" });
    const calls: string[] = [];
    const result = await executeProjectMemoryCommand(":memory search generated", {
      ...base,
      store,
      confirm: async (prompt) => {
        calls.push(prompt);
        return true;
      },
    });
    assert.equal(result.ok, true);
    assert.match(result.message, /generated files/);
    assert.doesNotMatch(result.message, /workspace\/project/);
    assert.deepEqual(calls, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("memory suggestions require an exact confirmation; local notes are absent from recall until separately enabled", async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), "project-memory-cli-suggestions-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const store = new ProjectMemoryStore({
    projectRoot, filePath: join(projectRoot, "memory.json"), contextFilePath: join(projectRoot, "grants.json"),
  });
  const prompts: string[] = [];
  let allow = false;
  const run = (line: string) => executeProjectMemoryCommand(line, { store, confirm: async prompt => {
    prompts.push(prompt); return allow;
  } });
  const suggestions = await run(':memory suggest "决策：我们决定用 SQLite 支持离线缓存。"');
  assert.equal(suggestions.ok, true);
  assert.equal(prompts.length, 0);
  const id = suggestions.message.match(/suggestion-[a-z0-9]+/u)?.[0];
  assert.ok(id);
  assert.equal((await run(":memory accept " + id)).ok, false);
  assert.match(prompts[0], /SQLite/);
  assert.deepEqual(await store.list(), []);
  allow = true;
  assert.equal((await run("/memory accept " + id)).ok, true);
  assert.doesNotMatch((await run(":memory recall SQLite")).message, /离线缓存/);
  const record = (await store.list())[0]!;
  assert.equal((await run(":memory context " + record.id + " on")).ok, true);
  assert.match((await run(":memory recall SQLite")).message, /离线缓存/);
  allow = false;
  assert.equal((await run(":memory context " + record.id + " off")).ok, false);
  assert.ok((await store.recall("SQLite")).length);
  allow = true;
  assert.equal((await run("/memory context " + record.id + " off")).ok, true);
  assert.equal((await store.recall("SQLite")).length, 0);
  assert.equal((await run(":memory accept " + id)).ok, false);
  assert.equal((await run(":memory add --context cache policy")).ok, true);
  assert.match(prompts.at(-1)!, /model context/i);
  assert.equal((await store.recall("cache")).length, 1);
  assert.equal((await run(":memory add --context api_key=secret-abcdef")).ok, false);
  assert.equal((await run(":memory accept ../fake")).ok, false);
});

test("CLI forget does not delete a note edited during the confirmation prompt", async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), "project-memory-cli-review-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const filePath = join(projectRoot, "memory.json");
  const store = new ProjectMemoryStore({ projectRoot, filePath });
  const record = await store.add({ content: "Cache architecture" });
  const result = await executeProjectMemoryCommand(":memory forget " + record.id, {
    store,
    confirm: async () => {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(filePath, JSON.stringify({ version: 1, records: [{ ...record, content: "Changed by another process" }] }));
      return true;
    },
  });
  assert.equal(result.ok, false);
  assert.equal((await store.list())[0].content, "Changed by another process");
});

test("CLI edit requires confirmation, updates fields, and resets recall unless reconfirmed", async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), "project-memory-cli-edit-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const store = new ProjectMemoryStore({
    projectRoot, filePath: join(projectRoot, "memory.json"), contextFilePath: join(projectRoot, "grants.json"),
  });
  const record = await store.add({ content: "Old cache policy", source: "docs", confidence: "low", contextEnabled: true });
  const prompts: string[] = [];
  let allow = false;
  const run = (line: string) => executeProjectMemoryCommand(line, { store, confirm: async prompt => {
    prompts.push(prompt); return allow;
  } });
  assert.equal((await run(`:memory edit ${record.id} --confidence high "New cache policy"`)).ok, false);
  assert.equal((await store.list())[0]?.content, "Old cache policy");
  allow = true;
  const edited = await run(`:memory edit ${record.id} --source "team docs" --confidence high --category convention "New cache policy"`);
  assert.equal(edited.ok, true);
  assert.match(edited.message, /Updated project memory/);
  assert.match(prompts.at(-1) ?? "", /New cache policy/);
  const updated = (await store.list())[0]!;
  assert.equal(updated.id, record.id);
  assert.equal(updated.createdAt, record.createdAt);
  assert.equal(updated.content, "New cache policy");
  assert.equal(updated.source, "team docs");
  assert.equal(updated.confidence, "high");
  assert.equal(updated.category, "convention");
  assert.equal(updated.contextEnabled === true, false);
  assert.deepEqual(await store.recall("New cache policy"), []);
  const reconfirmed = await run(`:memory edit ${record.id} --context "Reconfirmed cache policy"`);
  assert.equal(reconfirmed.ok, true);
  assert.deepEqual((await store.recall("Reconfirmed cache policy")).map(item => item.id), [record.id]);
  assert.equal((await run(`:memory edit ${record.id} "api_key=secret-abcdef"`)).ok, false);
  assert.equal((await run(":memory edit memory-00000000 note")).ok, false);
});
