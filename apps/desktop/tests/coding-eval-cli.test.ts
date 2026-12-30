import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

test("CLI lists cases without a provider, validates selectors, and runs the selected task with a real judge", async t => {
  const script = fileURLToPath(new URL("../dist/coding-eval-cli.js", import.meta.url));
  const home = await mkdtemp(join(tmpdir(), "dev-agent-eval-cli-"));
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    calls++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ message: {
      role: "assistant", content: "function solve(input){return [...new Set(input.map(e=>e.id))].join(',');}",
    }, prompt_eval_count: 12, eval_count: 7, done: true }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  const run = async (...args: string[]) => await promisify(execFile)(process.execPath, [script, ...args], {
    cwd: home, timeout: 20_000, env: { PATH: process.env.PATH, HOME: home,
      OLLAMA_BASE_URL: "http://127.0.0.1:" + (server.address() as any).port },
  });
  const page = JSON.parse((await run("--list", "--json")).stdout);
  assert.ok(page.cases.some(item => item.id === "dedupe-events"));
  assert.equal(page.models[0].id, "default");
  await writeFile(join(home, "models.json"), JSON.stringify({
    defaultProvider: "ollama", defaultModel: "explicit-local",
    profiles: { second: { provider: "ollama", model: "second-local" } },
  }));
  await writeFile(join(home, "bad.json"), "not-json");
  const explicit = JSON.parse((await run("--config", "models.json", "--list", "--json")).stdout);
  assert.deepEqual(explicit.models.map(m => m.label), ["ollama/explicit-local", "ollama/second-local"]);
  for (const args of [["--run", "--cases", "unknown"], ["--cases", "dedupe-events"], ["--run", "--attempts", "4"],
    ["--run", "--config", "missing.json"], ["--run", "--config", "bad.json"], ["--run", "--config", "."],
    ["--extended-output"], ["--run", "--timeout-ms", "120001"],
    ["--run", "--extended-output", "--timeout-ms", "300001"],
    ["--run", "--models", "https://unknown.invalid"], ["--run", "--run"]]) {
    await assert.rejects(run(...args), { code: 2 });
  }
  assert.equal(calls, 0);
  const result = await run("--run", "--config", "models.json", "--models", "second", "--cases", "dedupe-events", "--json");
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "completed");
  assert.equal(report.maxOutputTokens, 1536);
  assert.equal(report.timeoutMs, 90000);
  assert.equal(report.models[0].label, "ollama/second-local");
  assert.equal(report.models[0].report.passed, 1);
  assert.equal(report.models[0].report.totalTokens, 19);
  assert.equal(calls, 1);
  assert.doesNotMatch(result.stdout, /function solve|127\.0\.0\.1/);
  const longer = JSON.parse((await run("--run", "--cases", "dedupe-events", "--extended-output", "--json")).stdout);
  assert.equal(longer.maxOutputTokens, 4096);
  assert.equal(longer.timeoutMs, 300000);
  assert.equal(calls, 2);
  const human = await run("--run", "--config", "models.json", "--models", "second", "--cases", "merge-ranges");
  assert.match(human.stdout, /ollama\/second-local/);
  assert.match(human.stdout, /Categories: bugfix 0\/1/);
  assert.doesNotMatch(human.stdout, /function solve|127\.0\.0\.1/);
  assert.equal(calls, 3);
});

test("evaluation and chat honor the same configured provider endpoint without printing connection details", async t => {
  const home = await mkdtemp(join(tmpdir(), "dev-agent-eval-config-"));
  const script = fileURLToPath(new URL("../dist/coding-eval-cli.js", import.meta.url));
  const seen: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    seen.push(req.url + " " + req.headers.authorization);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant",
      content: "function solve(input){return [...new Set(input.map(e=>e.id))].join(',');}" }, finish_reason: "stop" }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  await writeFile(join(home, "test.json"), JSON.stringify({
    defaultProvider: "openai", defaultModel: "fake-local",
    apiKeys: { openai: "local-test-only" },
    baseUrls: { openai: "http://127.0.0.1:" + (server.address() as any).port + "/v1" },
  }));
  const invoke = (...args: string[]) => promisify(execFile)(process.execPath, [script, "--json", "--config", "test.json", ...args], {
    cwd: home, timeout: 15_000, env: { PATH: process.env.PATH, HOME: home },
  });
  const { stdout } = await invoke("--list");
  assert.deepEqual(JSON.parse(stdout).models, [{ id: "default", label: "openai/fake-local" }]);
  assert.deepEqual(seen, []);
  const result = await invoke("--run", "--cases", "dedupe-events");
  assert.equal(JSON.parse(result.stdout).models[0].report.passed, 1);
  assert.deepEqual(seen, ["/v1/chat/completions Bearer local-test-only"]);
  assert.doesNotMatch(stdout + result.stdout + result.stderr, /127\.0\.0\.1|local-test-only/);
});

test("CLI previews the exact previous setup, can repeat after a profile rename, and compares without calling a provider", async t => {
  const home = await mkdtemp(join(tmpdir(), "dev-agent-eval-repeat-cli-"));
  const script = fileURLToPath(new URL("../dist/coding-eval-cli.js", import.meta.url));
  const seen: any[] = [];
  let valid = true;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body));
    const source = valid ? "function solve(input){return [...new Set(input.map(e=>e.id))].join(',');}" : "function solve(input){return 0;}";
    res.end(JSON.stringify({ done: true, message: { role: "assistant", content: source }, prompt_eval_count: 12, eval_count: 7 }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  const run = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [script, "--json", ...args], {
      cwd: home, timeout: 20_000,
      env: { PATH: process.env.PATH, HOME: home, OLLAMA_BASE_URL: "http://127.0.0.1:" + (server.address() as any).port },
    });
    return JSON.parse(stdout);
  };
  const choose = (name: string, model = "qwen3:fixture") => writeFile(join(home, "models.json"), JSON.stringify({
    defaultModel: "ordinary", profiles: { [name]: { provider: "ollama", model } },
  }));
  const file = ["--config", "models.json"];
  await choose("old");
  const baseline = await run(...file, "--run", "--models", "old", "--cases", "dedupe-events",
    "--effort", "deep", "--timeout-ms", "12345", "--extended-output");
  assert.equal(baseline.models[0].report.passed, 1);
  await choose("renamed");
  const planned = await run(...file, "--from", baseline.runId);
  assert.deepEqual(planned.modelIds, ["renamed"]);
  assert.equal(planned.maxOutputTokens, 4096);
  assert.equal(planned.maxCalls, 1);
  assert.equal(seen.length, 1);
  for (const args of [["--models", "default"], ["--cases", "merge-ranges"], ["--effort", "deep"],
    ["--attempts", "2"], ["--timeout-ms", "5555"], ["--extended-output"], ["--history"]]) {
    await assert.rejects(run(...file, "--run", "--from", baseline.runId, ...args), { code: 2 });
  }
  await choose("old", "different");
  await assert.rejects(run(...file, "--run", "--from", baseline.runId), { code: 2 });
  assert.equal(seen.length, 1);
  await choose("renamed");
  valid = false;
  const after = await run(...file, "--run", "--from", baseline.runId);
  assert.equal(after.repeatOf, baseline.runId);
  assert.notEqual(after.runId, baseline.runId);
  assert.equal(after.timeoutMs, 12345);
  assert.equal(after.maxOutputTokens, 4096);
  assert.equal(after.effort, "deep");
  assert.equal(seen[1].think, true);
  assert.equal(seen[1].model, seen[0].model);
  assert.equal(seen[1].options.num_predict, 4096);
  const pair = [baseline.runId, after.runId].join(",");
  const comparison = await run("--compare", pair);
  assert.equal(comparison.summary.regressed, 1);
  assert.equal(comparison.models[0].cases[0].change, "regressed");
  assert.doesNotMatch(JSON.stringify(comparison), /function solve|127\.0\.0\.1|models\.json/);
  await assert.rejects(run("--compare", pair, "--require-no-regressions"), { code: 1 });
  await assert.rejects(run("--compare", pair, "--run"), { code: 2 });
  await assert.rejects(run("--compare", pair + ",extra"), { code: 2 });
  await assert.rejects(run("--compare", after.runId + "," + after.runId), { code: 2 });
  await assert.rejects(run("--compare", "missing," + after.runId), { code: 2 });
  assert.equal(seen.length, 2);
});
