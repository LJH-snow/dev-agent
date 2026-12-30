import assert from "node:assert/strict";
import test from "node:test";
import {
  AdaptiveModelProvider, BudgetRefusal, ModelRouter, ModelRoutingController, ModelSpeedModeController,
  ProfileSession, SessionModelBudget, resolveModelSelection,
  type ModelProvider, type AdaptiveRouteDecision,
} from "../dist/index.js";

const user = (content: string) => [{ role: "user" as const, content }];
const usage = { promptTokens: 8, completionTokens: 4, totalTokens: 12 };
function provider(model: string, chat?: ModelProvider["chat"]): ModelProvider {
  return { id: "ollama", model, chat: chat ?? (async () => ({ content: model, usage })) };
}

test("a turn pins its choice across tools, summaries and concurrent turns without retaining inputs", async () => {
  const speed = new ModelSpeedModeController();
  const controller = new ModelRoutingController(speed);
  const decisions: string[] = [];
  const model = new AdaptiveModelProvider({
    initial: provider("base"), controller, profiles: { fast: "quick", deep: "expert" },
    resolveProfile: name => provider(name),
    onRoute: route => { decisions.push([route.mode, model.model, speed.mode].join("/")); },
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const deep = model.withTurn("diagnose a deadlock in private-module", async () => {
    await gate;
    assert.equal(speed.mode, "deep");
    assert.equal(model.model, "expert");
    assert.equal((await model.chat([{ role: "tool", content: "hello" }])).content, "expert");
    assert.equal((await model.streamChat([{ role: "system", content: "Summarize" }, ...user("hi")])).content, "expert");
  });
  await model.withTurn("hello", async () => assert.equal((await model.chat(user("refactor"))).content, "quick"));
  release();
  await deep;
  assert.deepEqual(decisions, ["deep/expert/deep", "fast/quick/fast"]);
  assert.deepEqual(model.history().map(row => row.successes), [1, 1]);
  assert.doesNotMatch(JSON.stringify(model.history()), /private-module|hello|Summarize|deadlock/);
  assert.equal((await model.chat(user("ordinary"))).content, "base");
});

test("auto ranks only allowed candidates by price, manual takes the first, explicit keeps the original", async () => {
  const controller = new ModelRoutingController();
  const built: string[] = [];
  const routes: AdaptiveRouteDecision[] = [];
  const options = {
    controller, initial: provider("primary"),
    budget: new SessionModelBudget({}, {
      "local": { inputPerMillion: 0, outputPerMillion: 0 },
      "hosted": { inputPerMillion: 4, outputPerMillion: 12 },
    }),
    profiles: { balanced: ["hosted", "unknown", "local"] },
    resolveProfile: (name: string) => ({ model: name, create() { built.push(name); return provider(name); } }),
    onRoute: (decision: AdaptiveRouteDecision) => { routes.push(decision); },
  };
  const adaptive = new AdaptiveModelProvider(options);
  assert.equal((await adaptive.chat(user("fix a label"))).content, "local");
  assert.deepEqual(built, ["local"]);
  controller.setManualMode("balanced");
  assert.equal((await adaptive.chat(user("hello"))).content, "hosted");
  assert.equal((await new AdaptiveModelProvider({ ...options, explicit: true }).chat(user("hello"))).content, "primary");
  assert.deepEqual(built, ["local", "hosted"]);
  assert.deepEqual(routes.map(r => r.selection), ["price", "manual", "explicit"]);
});

test("a failed visible stream is never replayed; only the next similar turn can choose another candidate", async () => {
  const routes: AdaptiveRouteDecision[] = [];
  const tokens: string[] = [];
  const model = new AdaptiveModelProvider({
    controller: new ModelRoutingController(), initial: provider("base"),
    profiles: { fast: ["a", "b"], deep: ["a", "b"] },
    resolveProfile: name => name === "b" ? provider("b") : {
      ...provider("a"),
      async streamChat(_, options) {
        options?.onToken?.("first");
        throw new Error("private-failure");
      },
    }, onRoute: decision => { routes.push(decision); },
  });
  await assert.rejects(model.streamChat(user("hi"), { onToken: t => tokens.push(t) }), /private-failure/);
  assert.deepEqual(tokens, ["first"]);
  assert.equal((await model.chat(user("hi"))).content, "b");
  assert.equal(routes.at(-1).selection, "history");
  assert.equal((await model.chat(user("refactor"))).content, "a");
  for (let i = 0; i < 35; i++) await model.chat(user("hello"));
  assert.equal(model.history().find(h => h.profile === "b").successes, 32);
  assert.equal(model.history().find(h => h.mode === "fast" && h.profile === "a").failures, 1);
  assert.doesNotMatch(JSON.stringify(model.history()), /private-failure/);
});

test("slow fast-tier calls give equally priced alternatives a chance on the next greeting", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const choices: string[] = [];
  const model = new AdaptiveModelProvider({
    controller: new ModelRoutingController(), initial: provider("base"), profiles: { fast: ["a", "b"] },
    resolveProfile: name => name === "b" ? provider("b") : provider("a", async () => {
      t.mock.timers.tick(15_000);
      return { content: "a" };
    }),
    onRoute: route => { choices.push(route.selection); },
  });
  await model.chat(user("hi"));
  assert.equal((await model.chat(user("hi"))).content, "b");
  assert.equal(model.history()[0].averageMs, 15_000);
  assert.equal(choices[1], "latency");
});

test("unavailable profiles and unpriced tiers under a cost ceiling never leak into the default", async () => {
  const options = {
    controller: new ModelRoutingController(), initial: provider("base"),
    profiles: { fast: ["a", "b"] }, budget: new SessionModelBudget({ maxCostUsd: 1 }),
  };
  await assert.rejects(new AdaptiveModelProvider(options).chat(user("hi")), /profile/);
  await assert.rejects(new AdaptiveModelProvider({ ...options, resolveProfile: name => provider(name) }).chat(user("hi")), /pricing/);
  assert.equal(options.budget.snapshot().requests, 0);
});

test("caller cancellation never poisons profile reliability or triggers another provider", async () => {
  const cancelled = new AbortController();
  let calls = 0;
  const providerFor = (name: string) => provider(name, async () => {
    calls++;
    cancelled.abort();
    cancelled.signal.throwIfAborted();
    return { content: "unused" };
  });
  const model = new AdaptiveModelProvider({
    controller: new ModelRoutingController(), initial: provider("base"), profiles: { fast: ["a", "b"] },
    resolveProfile: providerFor,
  });
  await assert.rejects(model.chat(user("hi"), { signal: cancelled.signal }), { name: "AbortError" });
  await assert.rejects(model.chat(user("hi"), { signal: cancelled.signal }), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.deepEqual(model.history(), []);
});

test("a cost ceiling also checks the actual fallback before sending a request", async () => {
  let sent = false;
  const router = new ModelRouter({
    primary: provider("priced", async () => { throw new Error("unavailable"); }),
    resolveFallback: () => provider("unpriced", async () => { sent = true; return { content: "answer", usage }; }),
  });
  const budget = new SessionModelBudget({ maxCostUsd: 1 }, { priced: { inputPerMillion: 1, outputPerMillion: 1 } });
  await assert.rejects(budget.wrap(router).chat(user("hi")), /pricing/);
  assert.equal(sent, false);
});

test("a budget refusal between two tool calls cannot turn a successful model response into a profile failure", async () => {
  const budget = new SessionModelBudget({ maxTokens: 12 });
  const model = new AdaptiveModelProvider({
    controller: new ModelRoutingController(), initial: provider("base"), profiles: { fast: "short" },
    resolveProfile: name => provider(name), budget,
  });
  await model.withTurn("hi", async () => {
    await model.chat(user("hi"));
    await assert.rejects(model.chat([{ role: "tool", content: "tested" }]), /token budget/);
  });
  assert.equal(budget.snapshot().requests, 1);
  assert.equal(model.history()[0].failures, 0);
  assert.equal(model.history()[0].successes, 1);
});

test("unknown cost after a failed stream blocks redispatch without counting the same missing usage twice", async () => {
  const budget = new SessionModelBudget({ maxCostUsd: 5 }, { local: { inputPerMillion: 0, outputPerMillion: 0 } });
  const model = budget.wrap({
    ...provider("local"), async streamChat() { return { content: "no usage" }; },
  });
  await assert.rejects(model.streamChat(user("hi")), /unknown usage/);
  await assert.rejects(model.chat(user("hi")), /unknown usage/);
  assert.equal(budget.snapshot().unknownUsageRequests, 1);
  assert.equal(budget.snapshot().requests, 1);
});

test("the caller's abort still wins when a model completes late instead of rejecting", async () => {
  const controller = new AbortController();
  const budget = new SessionModelBudget({ maxTokens: 120 });
  const model = budget.wrap(provider("local", async () => {
    controller.abort();
    return { content: "too late", usage };
  }));
  await assert.rejects(model.chat(user("hi"), { signal: controller.signal }), { name: "AbortError" });
  assert.equal(budget.snapshot().tokens, 12);
});

test("the CLI description never exposes a credential-looking profile label", async () => {
  const controller = new ModelRoutingController();
  const model = new AdaptiveModelProvider({
    controller, initial: provider("base"), profiles: { fast: "token=private-value" },
    resolveProfile: () => provider("short"),
  });
  await model.chat(user("hi"));
  assert.doesNotMatch(controller.describe(), /private-value/u);
});

test("a late stream cannot emit additional text or reasoning after cancellation", async () => {
  const controller = new AbortController();
  const seen: string[] = [];
  const model = new SessionModelBudget().wrap({
    ...provider("local"),
    async streamChat(_messages, options) {
      options.onToken("before");
      controller.abort();
      options.onToken("late text");
      options.onReasoning("late reasoning");
      return { content: "late", usage };
    },
  });
  await assert.rejects(model.streamChat(user("hi"), {
    signal: controller.signal, onToken: value => seen.push(value), onReasoning: value => seen.push(value),
  }));
  assert.deepEqual(seen, ["before"]);
});

test("work scheduled during an earlier turn cannot inherit its provider after that turn completes", async () => {
  const model = new AdaptiveModelProvider({
    controller: new ModelRoutingController(), initial: provider("base"),
    profiles: { fast: "short", deep: "expert" }, resolveProfile: name => provider(name),
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let later!: Promise<string>;
  await model.withTurn("hi", async () => {
    later = gate.then(() => model.withTurn("refactor", async () => model.model));
  });
  release();
  assert.equal(await later, "expert");
});

test("short text transformations can use fast models while mixed and diagnostic requests retain deeper tiers", async () => {
  const { classifyPromptRoute } = await import("../dist/index.js");
  assert.equal(classifyPromptRoute("把这句提示翻译成英文：保存成功").mode, "fast");
  assert.equal(classifyPromptRoute("Summarize: releases are available locally").mode, "fast");
  assert.equal(classifyPromptRoute("Translate and refactor the migration").mode, "deep");
  assert.equal(classifyPromptRoute("Diagnose why checkout fails").mode, "deep");
  assert.equal(classifyPromptRoute("Summarize this module and implement a fix").mode, "balanced");
  assert.equal(classifyPromptRoute("翻译这句话，然后修改代码并运行测试").mode, "balanced");
});

test("a cost ceiling checks estimated fallback, default and explicit calls before dispatch", async () => {
  let fallbackCalls = 0;
  const router = new ModelRouter({
    primary: provider("cheap", async () => { throw new Error("unavailable"); }),
    resolveFallback: () => provider("expensive", async () => { fallbackCalls++; return { content: "answer", usage }; }),
  });
  const budget = new SessionModelBudget({ maxCostUsd: 0.01 }, {
    cheap: { inputPerMillion: 0.001, outputPerMillion: 0.001 },
    expensive: { inputPerMillion: 1000, outputPerMillion: 1000 },
  });
  await assert.rejects(budget.wrap(router).chat(user("hi")), /Estimated cost budget exceeded/);
  assert.equal(fallbackCalls, 0);

  for (const explicit of [false, true]) {
    let calls = 0;
    const adaptive = new AdaptiveModelProvider({
      controller: new ModelRoutingController(),
      initial: provider("expensive", async () => { calls++; return { content: "answer", usage }; }),
      explicit,
      budget: new SessionModelBudget({ maxCostUsd: 0.01 }, {
        expensive: { inputPerMillion: 1000, outputPerMillion: 1000 },
      }),
    });
    await assert.rejects(adaptive.chat(user("hi")), /Estimated cost budget exceeded/);
    assert.equal(calls, 0);
  }
});

test("local unknown-usage budget refusals do not poison routing history", async () => {
  const budget = new SessionModelBudget({ maxCostUsd: 1 }, { local: { inputPerMillion: 0, outputPerMillion: 0 } });
  const model = new AdaptiveModelProvider({
    controller: new ModelRoutingController(), initial: provider("base"), profiles: { fast: "local" },
    resolveProfile: () => provider("local", async () => ({ content: "no usage" })), budget,
  });
  await assert.rejects(model.chat(user("hi")), /unknown usage/);
  assert.equal(model.history().reduce((sum, row) => sum + row.failures, 0), 0);
});

test("routing snapshots redact path-like profile labels", () => {
  const config = {
    defaultProvider: "ollama", defaultModel: "m",
    profiles: { "/home/alice/private": { provider: "ollama", model: "m" } },
    routing: { profiles: { balanced: ["/home/alice/private"] } },
  };
  const session = new ProfileSession({
    config, initial: resolveModelSelection({ config }),
    create: ({ model }) => ({ id: "ollama", model, chat: async () => ({ content: "ok" }) }),
    pinned: false,
  });
  assert.doesNotMatch(JSON.stringify(session.snapshot()), /home|alice|private/);
});

test("routing budget estimate refusals use BudgetRefusal and allowed priced calls still dispatch", async () => {
  const unpriced = new AdaptiveModelProvider({
    controller: new ModelRoutingController(), initial: provider("base"), profiles: { fast: ["a"] },
    resolveProfile: () => provider("a"), budget: new SessionModelBudget({ maxCostUsd: 1 }),
  });
  await assert.rejects(unpriced.chat(user("hi")), error => error instanceof BudgetRefusal && /pricing/.test(error.message));

  const overCeiling = new AdaptiveModelProvider({
    controller: new ModelRoutingController(), initial: provider("base"), profiles: { fast: ["expensive"] },
    resolveProfile: () => provider("expensive"), budget: new SessionModelBudget({ maxCostUsd: 0.000001 }, {
      expensive: { inputPerMillion: 1000, outputPerMillion: 1000 },
    }),
  });
  await assert.rejects(overCeiling.chat(user("hi")), error => error instanceof BudgetRefusal && /Estimated cost budget exceeded/.test(error.message));

  for (const explicit of [false, true]) {
    let calls = 0;
    const allowed = new AdaptiveModelProvider({
      controller: new ModelRoutingController(),
      initial: provider("priced", async () => { calls++; return { content: "ok", usage }; }),
      explicit,
      budget: new SessionModelBudget({ maxCostUsd: 1 }, { priced: { inputPerMillion: 1, outputPerMillion: 1 } }),
    });
    assert.equal((await allowed.chat(user("hi"))).content, "ok");
    assert.equal(calls, 1);
  }

  let fallbackCalls = 0;
  const fallbackRouter = new ModelRouter({
    primary: provider("cheap", async () => { throw new Error("unavailable"); }),
    resolveFallback: () => provider("expensive", async () => { fallbackCalls++; return { content: "fallback", usage }; }),
  });
  const allowedBudget = new SessionModelBudget({ maxCostUsd: 10 }, {
    cheap: { inputPerMillion: 0.001, outputPerMillion: 0.001 },
    expensive: { inputPerMillion: 100, outputPerMillion: 100 },
  });
  assert.equal((await allowedBudget.wrap(fallbackRouter).chat(user("hi"))).content, "fallback");
  assert.equal(fallbackCalls, 1);
  assert.equal(allowedBudget.snapshot().requests, 1);
});

test("a time-budget refusal is a BudgetRefusal and does not poison routing history", async () => {
  const budget = new SessionModelBudget({ maxDurationMs: 20 });
  const model = new AdaptiveModelProvider({
    controller: new ModelRoutingController(), initial: provider("base"), profiles: { fast: "slow" },
    resolveProfile: () => provider("slow", async (_messages, options) => new Promise((_resolve, reject) => {
      options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true });
    })),
    budget,
  });
  await assert.rejects(model.chat(user("hi")), error => error instanceof BudgetRefusal && /time budget/.test(error.message));
  assert.equal(model.history().reduce((sum, row) => sum + row.failures, 0), 0);
});
