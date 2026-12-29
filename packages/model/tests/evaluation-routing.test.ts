import assert from "node:assert/strict";
import test from "node:test";
import {
  ProfileSession, resolveModelSelection, resolveModelRoutingConfig,
  type EvaluationMatch, type EvaluationReader, type ModelProvider,
} from "../dist/index.js";

function match(a = "small", b = "large", first: number | null = 0, second: number | null = 2): EvaluationMatch {
  return {
    runId: "eval-12345678-abcd-4123-8abc-123456789abc", updatedAt: new Date().toISOString(), total: 2,
    left: { label: "ollama/" + a, passed: first }, right: { label: "ollama/" + b, passed: second },
  };
}
function session(options: {
  read?: EvaluationReader; useEvaluations?: boolean; pinned?: boolean; maxCostUsd?: number;
  profiles?: string[]; before?: (model: string) => void;
} = {}) {
  const names = options.profiles ?? ["small", "large"];
  const config = {
    defaultProvider: "ollama", defaultModel: "override",
    profiles: Object.fromEntries(names.map(model => [model, { provider: "ollama", model }])),
    routing: {
      useEvaluations: options.useEvaluations ?? true,
      profiles: { balanced: names, deep: names, fast: names }, budget: { maxCostUsd: options.maxCostUsd },
    },
    pricing: Object.fromEntries(names.map((model, i) => [model, { inputPerMillion: i * 10 + 1, outputPerMillion: i * 10 + 1 }])),
  };
  const create = ({ model }: { model?: string }): ModelProvider => ({
    id: "ollama", model: model!,
    async chat() {
      options.before?.(model!);
      return { content: model!, usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 } };
    },
  });
  const s = new ProfileSession({
    config, initial: resolveModelSelection({ config }), create, pinned: options.pinned ?? false,
    readEvaluations: options.read ?? (async () => [match()]),
  });
  const ask = async (content: string) => (await s.provider.chat([{ role: "user", content }])).content;
  return { s, ask, last: () => s.snapshot().last };
}

test("only explicit coding intents consult scores, in the same tier, once per turn", async () => {
  const reads: string[] = [];
  const { s, ask, last } = session({ read: async (category, tier) => {
    reads.push(category + "/" + tier);
    return [match()];
  } });
  await s.provider.withTurn("请修复计算器的计费错误", async () => {
    assert.equal(await ask("hello"), "large");
    assert.equal(await ask("summarize"), "large");
    assert.equal(last()?.reason, "evaluation");
  });
  for (const message of ["Fix the checkout bug", "帮我给订单接口新增筛选功能", "Implement search", "Add pagination to the API",
    "重构这个模块", "Refactor the query builder"]) assert.equal(await ask(message), "large", message);
  assert.deepEqual(reads, ["bugfix/balanced", "bugfix/balanced", "feature/balanced", "feature/balanced",
    "feature/balanced", "refactor/deep", "refactor/deep"]);
  for (const message of [
    "hello", "Explain how to fix the bug", "翻译这句话：请修复登录问题", "How do I refactor this?", "修复错误并重构模块",
    "Do not fix the bug", "不要重构这段代码", "Summarize why the fix failed", "add 2 and 3", "记录新增功能的用法",
    "Write documentation for the new feature", "分析下面的崩溃日志", "what is a feature flag?", "翻译：重构登录接口",
    "下一步可以开发什么", "这个接口怎么实现？", "给我解释一下这个修复方案", "重构有哪些风险？",
    "请问这个功能是如何实现的", "Is this fix necessary?", "Tell me why this fix works",
    "Write an email describing the refactor", "We need a plan for the refactor", "Should we implement search?",
  ]) {
    assert.equal(await ask(message), "small", message);
    assert.equal(last()?.evaluation, undefined);
  }
  assert.equal(reads.length, 7);
  assert.doesNotMatch(JSON.stringify(s.snapshot()), /计费|checkout|builder/);
});

test("only the newest same-pair comparison is considered, even when labels swap sides", async () => {
  const newest = { ...match("large", "small", null, 0), outputLimited: true };
  const { ask, last } = session({ read: async () => [newest, match()] });
  assert.equal(await ask("fix checkout"), "small");
  assert.equal(last()?.evaluation?.status, "unjudged");
  assert.equal(last()?.evaluation?.reference?.runId, newest.runId);
  assert.equal(last()?.evaluation?.reference?.outputLimited, true);
});

test("a budget changed while loading a comparison cannot authorize the winning model", async () => {
  let release!: (data: readonly EvaluationMatch[]) => void;
  const pending = new Promise<readonly EvaluationMatch[]>(resolve => { release = resolve; });
  const { ask, s, last } = session({ read: () => pending });
  const response = ask("refactor checkout");
  s.budget.setLimit("maxCostUsd", 0.003);
  release([match()]);
  assert.equal(await response, "small");
  assert.equal(last()?.reason, "budget");
  assert.equal(last()?.evaluation, undefined);
});

test("explicit and manual choices, budget, recent failures and opt-out take precedence over scores", async () => {
  let reads = 0;
  const read: EvaluationReader = async () => { reads++; return [match()]; };
  const prompt = "Fix the invoice regression";
  const pinned = session({ pinned: true, read });
  assert.equal(await pinned.ask(prompt), "override");
  assert.equal(pinned.s.setUseEvaluations(true), false);
  const manual = session({ read });
  manual.s.setMode("deep");
  assert.equal(await manual.ask(prompt), "small");
  assert.equal(manual.last()?.reason, "manual");
  const limited = session({ read, maxCostUsd: 0.003 });
  assert.equal(await limited.ask(prompt), "small");
  assert.equal(limited.last()?.reason, "budget");
  const single = session({ read, profiles: ["small"] });
  assert.equal(await single.ask(prompt), "small");
  assert.equal(single.s.setUseEvaluations(true), false);
  const disabled = session({ read, useEvaluations: false });
  assert.equal(await disabled.ask(prompt), "small");
  assert.equal(reads, 0);
  assert.equal(disabled.s.setUseEvaluations(true), true);
  assert.equal(await disabled.ask(prompt), "large");
  assert.equal(disabled.s.setUseEvaluations(false), true);
  assert.equal(await disabled.ask(prompt), "small");
  const unstable = session({ read, before: model => { if (model === "large") throw new Error("offline"); } });
  await assert.rejects(unstable.ask(prompt), /offline/);
  assert.equal(await unstable.ask(prompt), "small");
  assert.equal(unstable.last()?.reason, "history");
  assert.equal(reads, 2);
});

test("no winner on incomplete comparisons, ties, unjudged cases or conflicting scores", async () => {
  for (const [matches, expected] of [
    [[], "insufficient"], [[match("other")], "insufficient"], [[match("small", "large", 1, 1)], "tie"],
    [[match("small", "large", null)], "unjudged"],
  ] as const) {
    const { ask, last } = session({ read: async () => matches });
    assert.equal(await ask("fix login"), "small");
    assert.equal(last()?.reason, "price");
    assert.equal(last()?.evaluation?.status, expected);
    if (expected === "tie") assert.equal(last()?.evaluation?.reference?.runId, matches[0]?.runId);
  }
  const profiles = ["small", "large", "mid"];
  const comparisons = [match()];
  const { ask, last } = session({ profiles, read: async () => comparisons });
  assert.equal(await ask("fix login"), "small");
  comparisons.push(match("mid", "large"));
  assert.equal(await ask("fix login"), "large");
  assert.equal(last()?.evaluation?.comparisons.length, 2);
  comparisons.splice(1, 1, match("large", "mid"), match("mid", "small"));
  assert.equal(await ask("fix login"), "small");
  assert.equal(last()?.evaluation?.status, "conflict");
});

test("a broken evaluation source leaves normal selection intact and never leaks errors", async () => {
  const { s, ask, last } = session({ read: async () => { throw new Error("private-file-path"); } });
  assert.equal(await ask("修复表格"), "small");
  assert.equal(last()?.reason, "price");
  assert.doesNotMatch(JSON.stringify(s.snapshot()), /private-file-path/);
  for (const value of ["true", null, 1, {}, []]) assert.throws(() => resolveModelRoutingConfig({ useEvaluations: value }), /routing/i);
});

test("preview reads matching scores without reserving a budget, changing speed or recording a turn", async () => {
  let calls = 0;
  const { s, ask, last } = session({ before: () => { calls++; } });
  await ask("hello");
  const previous = last();
  const history = s.provider.history();
  const preview = await s.preview("Refactor private database code");
  assert.equal(preview.reason, "evaluation");
  assert.equal(preview.profile, "large");
  assert.equal(preview.tier, "deep");
  assert.equal(preview.evaluation?.category, "refactor");
  assert.ok(preview.estimatedRequestCostUsd > 0);
  assert.equal(calls, 1);
  assert.deepEqual(last(), previous);
  assert.deepEqual(s.provider.history(), history);
  assert.equal(s.controller.currentMode, "fast");
  assert.equal(s.budget.snapshot().requests, 1);
  assert.doesNotMatch(JSON.stringify(preview), /private database/);
  assert.equal(await ask("Refactor private database code"), preview.model);
  const blocked = session({ maxCostUsd: 0 });
  await assert.rejects(blocked.s.preview("fix this bug"), /budget/);
  assert.equal(blocked.last(), undefined);
  assert.equal(blocked.s.budget.snapshot().requests, 0);
});

test("two names pointing at the same actual model do not offer a comparison toggle", async () => {
  const config = {
    defaultProvider: "ollama", defaultModel: "same",
    profiles: { first: { provider: "ollama", model: "same" }, second: { provider: "ollama", model: "same" } },
    routing: { useEvaluations: true, profiles: { balanced: ["first", "second"] } },
  };
  const s = new ProfileSession({
    config, initial: resolveModelSelection({ config }), pinned: false,
    readEvaluations: async () => assert.fail("no distinct models"),
    create: () => ({ id: "ollama", model: "same", chat: async () => ({ content: "ok" }) }),
  });
  assert.equal(s.snapshot().evaluationsAvailable, false);
  assert.equal(s.setUseEvaluations(true), false);
  assert.equal((await s.preview("Fix the invoice")).evaluation, undefined);
});

test("a provider fallback never gets credit for the benchmark winner's score", async () => {
  const config = {
    profiles: { low: { provider: "ollama", model: "small" }, high: { provider: "ollama", model: "large" } },
    defaultProfile: "low",
    fallback: { enabled: true, order: ["high", "low"] },
    routing: { useEvaluations: true, profiles: { balanced: ["low", "high"] } },
  };
  const calls: string[] = [];
  const s = new ProfileSession({
    config, initial: resolveModelSelection({ config }), pinned: false, readEvaluations: async () => [match()],
    create: ({ provider, model }) => ({
      id: provider, model: model!, async chat() {
        calls.push(model!);
        if (model === "large") throw new Error("429 rate limit");
        return { content: "ok" };
      },
    }),
  });
  const prompt = "Fix checkout totals";
  assert.equal((await s.preview(prompt)).model, "large");
  assert.equal(calls.length, 0);
  await s.provider.chat([{ role: "user", content: prompt }]);
  const { last, history } = s.snapshot();
  assert.equal(last.model, "small");
  assert.equal(last.evaluation.winner, "ollama/large");
  assert.equal(last.usedFallback, true);
  assert.deepEqual(calls, ["large", "small"]);
  assert.equal(history[0].failures, 1);
  assert.equal((await s.preview(prompt)).reason, "history");
});

test("a reasoning-only answer affects the next turn without replaying this one, and tool-only replies are valid", async () => {
  const { AdaptiveModelProvider, ModelRoutingController } = await import("../dist/index.js");
  const calls: string[] = [];
  const provider = (model: string): ModelProvider => ({
    id: "ollama", model,
    async chat() {
      calls.push(model);
      return model === "thinking" ? { content: " ", reasoning: "private model thoughts" }
        : { content: "", toolCalls: [{ id: "one", name: "read", input: {} }] };
    },
    async streamChat(_, options) {
      options.onToken("visible result");
      return { content: "" };
    },
  });
  const s = new AdaptiveModelProvider({
    initial: provider("default"), controller: new ModelRoutingController(), resolveProfile: provider,
    profiles: { balanced: ["thinking", "backup"], deep: ["thinking", "backup"] },
  });
  const draft = [{ role: "user" as const, content: "Fix invoice rounding" }];
  await s.chat(draft);
  assert.deepEqual(calls, ["thinking"]);
  assert.equal(s.history()[0].failures, 1);
  assert.equal((await s.chat(draft)).toolCalls?.[0].name, "read");
  assert.equal(s.history()[1].successes, 1);
  assert.deepEqual(calls, ["thinking", "backup"]);
  const tokens: string[] = [];
  await s.streamChat([{ role: "user", content: "Refactor invoice rounding" }], { onToken: t => tokens.push(t) });
  assert.deepEqual(tokens, ["visible result"]);
  assert.equal(s.history()[2].successes, 1);
  assert.doesNotMatch(JSON.stringify(s.history()), /thoughts|visible result|invoice/);
});

test("a project may put explicit coding tasks in a configured tier and use only comparable effort there", async () => {
  const config = {
    defaultProvider: "ollama", defaultModel: "base",
    profiles: {
      small: { provider: "ollama", model: "qwen3:small" }, large: { provider: "ollama", model: "qwen3:large" },
    },
    pricing: {
      "qwen3:small": { inputPerMillion: 0, outputPerMillion: 0 },
      "qwen3:large": { inputPerMillion: 1, outputPerMillion: 1 },
    },
    routing: { useEvaluations: true, taskTiers: { refactor: "fast", bugfix: "balanced" },
      profiles: { fast: ["small", "large"], balanced: "small", deep: "large" } },
  };
  const reads: string[] = [];
  const calls: unknown[] = [];
  const current = (pinned: boolean) => new ProfileSession({
    config, initial: resolveModelSelection({ config }), pinned,
    readEvaluations: async (category, mode) => {
      reads.push(category + "/" + mode);
      return [match("qwen3:small", "qwen3:large")];
    },
    create: ({ provider, model }) => ({
      id: provider, model: model!, async chat(_, options) { calls.push(options?.think); return { content: model! }; },
    }),
  });
  const draft = "Refactor the event processor";
  const s = current(false);
  assert.equal(s.snapshot().evaluationsAvailable, true);
  const result = await s.preview(draft);
  assert.equal(result.tier, "fast");
  assert.equal(result.complexity, "task-tier");
  assert.equal(result.task, "refactor");
  assert.equal(result.model, "qwen3:large");
  assert.equal(result.reason, "evaluation");
  // Lowering reasoning effort must not price a refactor as a 64-token greeting.
  const capped = current(false);
  capped.budget.setLimit("maxCostUsd", 0.001);
  const filtered = await capped.preview(draft);
  assert.equal(filtered.model, "qwen3:small");
  assert.equal(filtered.reason, "budget");
  await s.provider.chat([{ role: "user", content: draft }]);
  assert.deepEqual(calls, [false]);
  assert.equal((await s.preview("Fix a deadlock")).tier, "balanced");
  assert.equal((await s.preview("Explain this refactor")).tier, "deep");
  assert.equal((await s.preview("Refactor and fix checkout")).tier, "deep");
  const greeting = await s.preview("hello");
  assert.equal(greeting.model, "qwen3:small");
  assert.equal(greeting.reason, "price");
  assert.equal(greeting.evaluation, undefined);
  const fixed = await current(true).preview(draft);
  assert.equal(fixed.model, "base");
  assert.equal(fixed.tier, "deep");
  s.setMode("balanced");
  assert.equal((await s.preview(draft)).tier, "balanced");
  assert.deepEqual(reads, ["refactor/fast", "refactor/fast"]);
});

test("coding task tiers reject unknown, unavailable or non-string destinations", () => {
  const profiles = { balanced: ["one", "two"] };
  for (const taskTiers of [[], null, { unknown: "balanced" }, { feature: "fast" }, { refactor: 3 }, { bugfix: "auto" }]) {
    assert.throws(() => resolveModelRoutingConfig({ profiles, taskTiers }), /routing/i);
  }
});
