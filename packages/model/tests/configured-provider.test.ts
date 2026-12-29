import assert from "node:assert/strict";
import test from "node:test";
import { createConfiguredProvider } from "../dist/index.js";

test("provider construction stays offline and uses the same connection precedence for each entry point", async t => {
  const keys = ["DEV_AGENT_OPENAI_BASE_URL", "OPENAI_BASE_URL", "OPENAI_API_KEY", "DEV_AGENT_OPENAI_API_KEY"];
  const saved = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i];
  }));
  for (const key of keys) delete process.env[key];
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    calls.push(url + " " + new Headers(options.headers).get("authorization"));
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  });
  const choice = { provider: "openai" as const, model: "test-model" };
  const legacy = { apiKeys: { openai: "fake-legacy" }, baseUrls: { openai: "https://legacy.invalid/v1" } };
  const scoped = { ...legacy, providers: { openai: { baseUrl: "https://scoped.invalid/v1", apiKey: "fake-scoped" } } };
  const one = createConfiguredProvider(choice, legacy);
  const two = createConfiguredProvider(choice, scoped);
  process.env.OPENAI_BASE_URL = "https://second.invalid";
  process.env.DEV_AGENT_OPENAI_BASE_URL = "https://first.invalid/v1";
  process.env.OPENAI_API_KEY = "fake-first";
  process.env.DEV_AGENT_OPENAI_API_KEY = "fake-second";
  const three = createConfiguredProvider(choice, scoped);
  assert.throws(() => createConfiguredProvider(choice, { providers: { openai: { enabled: false } } }), /disabled/);
  assert.equal(calls.length, 0);
  for (const provider of [one, two, three]) await provider.chat([{ role: "user", content: "test" }]);
  assert.deepEqual(calls, [
    "https://legacy.invalid/v1/chat/completions Bearer fake-legacy",
    "https://scoped.invalid/v1/chat/completions Bearer fake-scoped",
    "https://first.invalid/v1/chat/completions Bearer fake-first",
  ]);
});
