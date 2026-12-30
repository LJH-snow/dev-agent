import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const paths = () => import("../dist/session-paths.js");
const listing = () => import("../dist/session-list.js");

test("session path helpers preserve overrides, project state and user defaults", async () => {
  const { memoryFilePath, resolveRuntimePath, sessionDir } = await paths();
  const root = resolve("temporary-project");
  assert.equal(resolveRuntimePath(undefined, root), undefined);
  assert.equal(resolveRuntimePath("   ", root), undefined);
  assert.equal(resolveRuntimePath("relative/file.json", root), join(root, "relative/file.json"));
  assert.equal(resolveRuntimePath("/absolute/file.json", root), "/absolute/file.json");
  const previous = { session: process.env.DEV_AGENT_SESSION_DIR, memory: process.env.DEV_AGENT_MEMORY_FILE };
  try {
    delete process.env.DEV_AGENT_SESSION_DIR;
    delete process.env.DEV_AGENT_MEMORY_FILE;
    assert.equal(sessionDir(root, true), join(root, ".dev-agent", "sessions"));
    assert.equal(sessionDir(root, false), join(homedir(), ".dev-agent", "sessions"));
    assert.equal(memoryFilePath("work", root, true), join(root, ".dev-agent", "sessions", "work.json"));
    assert.equal(memoryFilePath("work", root, false), join(homedir(), ".dev-agent", "sessions", "work.json"));
    process.env.DEV_AGENT_SESSION_DIR = "custom-sessions";
    process.env.DEV_AGENT_MEMORY_FILE = "custom-memory.json";
    assert.equal(sessionDir(root, true), join(root, "custom-sessions"));
    assert.equal(memoryFilePath("work", root, true), join(root, "custom-memory.json"));
  } finally {
    if (previous.session === undefined) delete process.env.DEV_AGENT_SESSION_DIR;
    else process.env.DEV_AGENT_SESSION_DIR = previous.session;
    if (previous.memory === undefined) delete process.env.DEV_AGENT_MEMORY_FILE;
    else process.env.DEV_AGENT_MEMORY_FILE = previous.memory;
  }
});

test("session list rows sort newest first, tie-break by filename and stay bounded", async () => {
  const { compareSessionListRows, insertNewestSessionCandidate } = await listing();
  const older = { file: "b.json", size: 1, modified: new Date(1000) };
  const sameOlder = { file: "a.json", size: 1, modified: new Date(1000) };
  const newer = { file: "c.json", size: 1, modified: new Date(2000) };
  assert.deepEqual([older, sameOlder, newer].sort(compareSessionListRows), [newer, sameOlder, older]);
  const candidates: { file: string; size: number; modified: Date; metadataReadable: boolean }[] = [];
  for (let index = 0; index < 300; index += 1) {
    insertNewestSessionCandidate(candidates, {
      file: `session-${String(index).padStart(3, "0")}.json`,
      size: 1,
      modified: new Date(index),
      metadataReadable: true,
    });
  }
  assert.equal(candidates.length, 256);
  assert.equal(candidates[0]?.file, "session-299.json");
  assert.equal(candidates.at(-1)?.file, "session-044.json");
});

test("collectSessionList reads bounded session metadata and ignores non-json entries", async t => {
  const { collectSessionList } = await listing();
  const directory = await mkdtemp(join(tmpdir(), "dev-agent-session-list-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const session = JSON.stringify({ version: 1, entries: [] });
  await writeFile(join(directory, "older.json"), session);
  await writeFile(join(directory, "newer.json"), session);
  await writeFile(join(directory, "notes.txt"), "ignored");
  const old = new Date(1_700_000_000_000);
  const recent = new Date(1_700_000_100_000);
  await utimes(join(directory, "older.json"), old, old);
  await utimes(join(directory, "newer.json"), recent, recent);
  const result = await collectSessionList(directory);
  assert.equal(result.total, 2);
  assert.deepEqual(result.rows.map(row => row.file), ["newer.json", "older.json"]);
  assert.equal(result.rows[0]?.size, Buffer.byteLength(session));
  assert.deepEqual(await collectSessionList(join(directory, "missing")), { rows: [], total: 0 });
});
