import "../../../scripts/isolated-test-home.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ChatSession, type StreamEvent } from "../dist/chat-session.js";

async function runLocalPlan(t: TestContext, invalid: boolean) {
  const cwd = await mkdtemp(join(tmpdir(), "issue-chat-"));
  const file = join(cwd, "README");
  await writeFile(file, "Hello World!\n");
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    const args = requests.length === 1 ? { action: "read", path: "README" } : {
      action: "preview", changes: [invalid
        ? { action: "edit", path: "README", oldText: "does not exist" }
        : { action: "write", path: "README", content: "Hello World!\n\nA project for learning GitHub.\n" }],
    };
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.end(JSON.stringify({ done: true, message: {
      role: "assistant", content: "", tool_calls: [{ function: { name: "filesystem", arguments: args } }],
    } }) + "\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const original = { ...process.env };
  const url = "http://127.0.0.1:" + (server.address() as any).port;
  Object.assign(process.env, { HOME: cwd, OLLAMA_BASE_URL: url, DEV_AGENT_MODEL_PROVIDER: "ollama", DEV_AGENT_MODEL: "local-fixture" });
  delete process.env.DEV_AGENT_RUST_BINARY;
  t.after(async () => {
    for (const k of ["HOME", "OLLAMA_BASE_URL", "DEV_AGENT_MODEL_PROVIDER", "DEV_AGENT_MODEL", "DEV_AGENT_RUST_BINARY"]) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd, { force: true, recursive: true });
  });
  const memory = join(cwd, "session.json");
  const session = new ChatSession({ workingDirectory: cwd, sessionId: "task-doc", memoryFilePath: memory, mcpServers: [], maxTurns: 6 });
  const events: StreamEvent[] = [];
  await session.run("Prepare changes", event => events.push(event), {
    mode: "plan", issue: { reference: "untrusted-issue-body", fileHints: ["README"], analyze: false },
  });
  assert.equal(await readFile(file, "utf8"), "Hello World!\n");
  assert.doesNotMatch(await readFile(memory, "utf8"), /untrusted-issue-body/);
  return { requests, events };
}

test("a local Issue plan stops after a valid preview and waits for Apply without requesting duplicate edits", async t => {
  const { requests, events } = await runLocalPlan(t, false);
  assert.equal(requests.length, 2);
  assert.equal(events.filter(e => e.type === "plan-review").length, 1);
  assert.equal(events.at(-1)?.data.status, "done");
  assert.ok(requests.every(r => r.options.num_predict > 0 && r.options.num_predict <= 2048));
  assert.match(requests[1].messages.find(m => m.role === "user").content, /"action":"preview","changes":\[/);
});

test("two identical invalid Issue previews stop without a review or file change", async t => {
  const { requests, events } = await runLocalPlan(t, true);
  assert.equal(requests.length, 3);
  assert.ok(!events.some(e => e.type === "plan-review"));
  assert.equal(events.at(-1)?.data.status, "error");
});
