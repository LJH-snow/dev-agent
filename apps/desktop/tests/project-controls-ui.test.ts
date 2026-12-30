import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const modulePath = "../public/project-controls-ui.js";
const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const inspector = html.split('<aside id="runtime-inspector"')[1].split("</aside>")[0];

class Element {
  value = ""; textContent = ""; className = ""; checked = false; disabled = false; hidden = false;
  type = ""; children: Element[] = []; dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  private events = new Map<string, (event: any) => unknown>();
  readonly tag: string;
  constructor(tag: string) { this.tag = tag; }
  set innerHTML(_: string) { throw new Error("Untrusted text must not be parsed as HTML"); }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  addEventListener(name: string, handler: (event: any) => unknown) { this.events.set(name, handler); }
  emit(type: string) { return this.events.get(type)?.({ target: this, preventDefault() {} }); }
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.children = nodes; }
  get text(): string { return this.hidden ? "" : [this.textContent, ...this.children.map(child => child.text)].join(" "); }
  all(tag: string): Element[] {
    return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.all(tag)]);
  }
}

const record = {
  id: "memory-12345", revision: "original-version", content: "Run focused tests", source: "User", confidence: "high", recall: true,
};
const suggestion = {
  id: "candidate-abc", content: "<img src=x onerror=alert(1)>", source: "README.md",
  confidence: "medium", category: "convention",
};
function routing(changes = {}) {
  return {
    mode: "auto", configured: true, pinned: false,
    candidates: [
      { tier: "fast", profile: "shared", provider: "example", model: "small" },
      { tier: "deep", profile: "shared", provider: "example", model: "large" },
    ],
    last: { tier: "fast", profile: "shared", provider: "example", model: "small", reason: "latency" },
    budget: { tokens: 163, requests: 3, unpricedRequests: 1, estimatedCostUsd: 0.0123 },
    history: [
      { tier: "fast", profile: "shared", successes: 2, failures: 0, averageMs: 145 },
      { tier: "deep", profile: "shared", successes: 0, failures: 1, averageMs: 912 },
    ],
    recalledIds: [record.id],
    ...changes,
  };
}

async function fixture(handle: (url: string, body?: any) => Response | Promise<Response> | undefined = () => undefined) {
  // Use the actual inspector fields. Missing markup must not pass merely because the test created it.
  const nodes = new Map<string, Element>();
  for (const match of inspector.matchAll(/<([a-z0-9]+)\b[^>]*\bid="((?:memory|routing)-[^"]+)"[^>]*>/gu)) {
    const node = new Element(match[1]);
    node.checked = /\bchecked\b/.test(match[0]);
    nodes.set(match[2], node);
  }
  const get = (id: string) => { assert.ok(nodes.has(id), "Missing inspector control " + id); return nodes.get(id)!; };
  assert.equal(get("memory-panel").tag, "details");
  assert.equal(get("routing-panel").tag, "details");
  const { createProjectControls } = await import(modulePath);
  const requests: { url: string; body?: any }[] = [];
  const state = { sessionId: "first", draft: "", allow: false, confirmations: [] as string[], language: "en" };
  const opened: any[] = [];
  const ui = createProjectControls({
    documentRef: { getElementById: get, createElement: (tag: string) => new Element(tag) },
    openEvaluation: (selection: any) => opened.push(selection),
    getPrompt: () => state.draft,
    translate: (key: string, values = {}) => [state.language, key, ...Object.values(values)].join(" "),
    getSessionId: () => state.sessionId,
    confirmAction: (message: string) => { state.confirmations.push(message); return state.allow; },
    fetcher: async (url: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, body });
      const custom = handle(url, body);
      if (custom) return custom;
      if (url.startsWith("/api/model-routing?")) return Response.json(routing());
      if (url === "/api/project-memory" && !body) return Response.json({ records: [record], suggestions: [] });
      if (url === "/api/project-memory?suggest=1") return Response.json({ records: [record], suggestions: [suggestion] });
      return Response.json({ error: "private-error-value" }, { status: 400 });
    },
  });
  await ui.sessionChanged();
  return { ui, state, get, opened, requests, writes: () => requests.filter(request => request.body).map(request => request.body) };
}

test("memory search is local and a suggestion can be saved only after confirming the chosen recall setting", async () => {
  const { state, get, requests, writes, ui } = await fixture((url, body) =>
    url === "/api/project-memory" && body?.action === "accept"
      ? Response.json({ records: [record, { ...suggestion, id: "memory-12346", revision: "new", recall: false }] }) : undefined);
  assert.equal(requests.filter(({ url }) => url.includes("?suggest")).length, 0);
  assert.match(get("memory-list").text, /Run focused tests/);
  const search = get("memory-search");
  search.value = "missing";
  await search.emit("input");
  assert.equal(get("memory-list").children.length, 0);
  search.value = "USER";
  await search.emit("input");
  assert.equal(get("memory-list").children.length, 1);
  assert.equal(requests.length, 2);
  await get("memory-suggest").emit("click");
  const list = get("memory-suggestions-list");
  assert.ok(list.text.includes(suggestion.content));
  assert.equal(list.all("img").length, 0);
  assert.equal(list.all("input")[0].checked, false);
  state.language = "zh";
  ui.render();
  assert.equal(list.all("input")[0].checked, false);
  await list.all("button")[0].emit("click");
  assert.deepEqual(writes(), []);
  assert.match(state.confirmations[0], /zh memory.recallOff/);
  state.allow = true;
  await list.all("button")[0].emit("click");
  assert.deepEqual(writes(), [{ action: "accept", id: suggestion.id, recall: false, confirm: true }]);
  assert.equal(get("memory-suggestions").hidden, true);
  assert.ok(get("memory-list").text.includes(suggestion.content));
});

test("adding, changing recall and forgetting operate on the displayed record and preserve drafts on cancellation", async () => {
  const { get, state, writes } = await fixture((_, body) => !body ? undefined : Response.json({
    records: body.action === "forget" ? [] : [{ ...record, content: "Keep tests isolated", recall: body.recall,
      revision: body.action === "add" ? "added" : "recalled" }],
  }));
  const input = get("memory-content");
  input.value = "  Keep tests isolated  ";
  assert.equal(get("memory-recall").checked, false);
  await input.emit("input");
  await get("memory-form").emit("submit");
  assert.deepEqual(writes(), []);
  assert.match(state.confirmations[0], /memory.recallOff/);
  assert.ok(input.value.includes("Keep tests"));
  state.allow = true;
  await Promise.all([get("memory-form").emit("submit"), get("memory-form").emit("submit")]);
  assert.equal(input.value, "");
  assert.match(get("memory-list").text, /Keep tests isolated/);
  const action = (key: string) => get("memory-list").all("button").find(button => button.text.includes(key))!;
  await action("memory.enable").emit("click");
  assert.match(get("memory-list").text, /memory.disable/);
  await action("memory.forget").emit("click");
  assert.deepEqual(writes(), [
    { action: "add", content: "Keep tests isolated", recall: false, confirm: true },
    { action: "recall", id: record.id, revision: "added", recall: true, confirm: true },
    { action: "forget", id: record.id, revision: "recalled", confirm: true },
  ]);
  assert.equal(get("memory-list").children.length, 0);
});

test("manual recall opt-in is scoped to a single confirmed save", async () => {
  const { get, state, writes } = await fixture((_, body) => body && Response.json({
    records: [{ ...record, content: body.content, recall: body.recall }],
  }));
  state.allow = true;
  const input = get("memory-content");
  const recall = get("memory-recall");
  input.value = "Selected note";
  recall.checked = true;
  await input.emit("input");
  await get("memory-form").emit("submit");
  assert.equal(recall.checked, false);
  input.value = "Another note";
  await input.emit("input");
  await get("memory-form").emit("submit");
  assert.deepEqual(writes().map(body => body.recall), [true, false]);
  assert.match(state.confirmations[0], /memory.recallOn/);
  assert.match(state.confirmations[1], /memory.recallOff/);
});

test("suggestion recall opt-in affects only the chosen row and resets when suggestions are regenerated", async () => {
  const other = { ...suggestion, id: "suggestion-other", content: "Other note" };
  const { get, state, ui, writes } = await fixture((url, body) => {
    if (url.endsWith("?suggest=1")) return Response.json({ records: [record], suggestions: [suggestion, other] });
    if (body?.action === "accept") return Response.json({ records: [record] });
  });
  state.allow = true;
  await get("memory-suggest").emit("click");
  const list = get("memory-suggestions-list");
  const choice = list.all("input")[0];
  choice.checked = true;
  await choice.emit("change");
  state.language = "zh";
  ui.render();
  assert.deepEqual(list.all("input").map(input => input.checked), [true, false]);
  await list.all("button")[0].emit("click");
  assert.deepEqual(writes(), [{ action: "accept", id: suggestion.id, recall: true, confirm: true }]);
  assert.match(state.confirmations[0], /zh memory.recallOn/);
  const remaining = list.all("input")[0];
  assert.equal(remaining.checked, false);
  remaining.checked = true;
  await remaining.emit("change");
  await get("memory-suggest").emit("click");
  assert.deepEqual(list.all("input").map(input => input.checked), [false, false]);
});

test("a stale memory version keeps the reviewed row visible until the user refreshes", async () => {
  let revision = record.revision;
  const { get, state, writes } = await fixture((url, body) => {
    if (url !== "/api/project-memory") return undefined;
    if (body) return Response.json({ code: "stale-memory", error: "private-server-detail" }, { status: 409 });
    return Response.json({ records: [{ ...record, revision, content: "Note " + revision }], suggestions: [suggestion] });
  });
  assert.equal(get("memory-suggestions").hidden, true);
  state.allow = true;
  revision = "replacement";
  await get("memory-list").all("button").at(-1)!.emit("click");
  assert.deepEqual(writes(), [{ action: "forget", id: record.id, revision: "original-version", confirm: true }]);
  assert.match(get("memory-list").text, /Note original-version/);
  assert.match(get("memory-status").text, /memory.stale/);
  assert.doesNotMatch(get("memory-status").text, /private-server-detail/);
  await get("memory-refresh").emit("click");
  assert.match(get("memory-list").text, /Note replacement/);
});

test("a generic memory update rejection is reported as an error rather than stale", async () => {
  const { get, state } = await fixture((url, body) => {
    if (url !== "/api/project-memory" || !body) return undefined;
    return Response.json({ code: "memory-update-rejected" }, { status: 409 });
  });
  state.allow = true;
  await get("memory-list").all("button").at(-1)!.emit("click");
  assert.match(get("memory-status").text, /memory.error/);
  assert.doesNotMatch(get("memory-status").text, /memory.stale|memory-update-rejected/);
});

test("editing a saved note fills the form, requires fresh recall consent and submits the reviewed revision", async () => {
  const { get, state, writes } = await fixture((url, body) => {
    if (url !== "/api/project-memory" || !body) return undefined;
    if (body.action === "edit") return Response.json({
      records: [{ ...record, content: body.content, recall: body.recall, revision: "edited" }],
    });
    return undefined;
  });
  state.allow = true;
  const edit = get("memory-list").all("button").find(button => button.text.includes("memory.edit"));
  assert.ok(edit);
  await edit.emit("click");
  assert.equal(get("memory-content").value, record.content);
  assert.equal(get("memory-recall").checked, false);
  assert.match(get("memory-status").text, /memory.editing/);
  get("memory-content").value = "Updated focused tests";
  await get("memory-content").emit("input");
  await get("memory-form").emit("submit");
  assert.deepEqual(writes(), [{
    action: "edit", id: record.id, revision: record.revision, content: "Updated focused tests", recall: false, confirm: true,
  }]);
  assert.match(state.confirmations.at(-1) ?? "", /memory.confirm.edit/);
  assert.equal(get("memory-content").value, "");
  assert.match(get("memory-list").text, /Updated focused tests/);
});

test("the browser attaches the capability only to protected same-origin reads and existing mutations", async () => {
  const window = {
    location: new URL("http://127.0.0.1:5050"),
    fetch: async (_url: string, init?: RequestInit) => new Headers(init?.headers).get("x-dev-agent-capability"),
  };
  const document = { querySelector: () => ({ getAttribute: () => "test-capability" }) };
  const start = html.indexOf("const desktopCapabilityToken");
  const end = html.indexOf("const messages =", start);
  runInNewContext(html.slice(start, end), { document, window, URL, Request, Headers });
  assert.equal(await window.fetch("/api/project-memory?suggest=1"), "test-capability");
  assert.equal(await window.fetch("/api/model-routing?sessionId=first"), "test-capability");
  assert.equal(await window.fetch("/api/chat", { method: "POST" }), "test-capability");
  for (const other of ["/api/project-memory/fake", "/api/chat", "https://outside.invalid/api/model-routing"]) {
    assert.equal(await window.fetch(other), null);
  }
});

test("routing exposes the actual choice, incomplete costs and per-tier history and rolls back a rejected mode", async () => {
  const { get, writes, state } = await fixture((url, body) =>
    url === "/api/model-routing" && body.mode === "deep" ? Response.json(routing({ mode: "deep" })) : undefined);
  assert.match(get("routing-last").text, /small/);
  assert.match(get("routing-reason").text, /routing.reason.latency/);
  assert.match(get("routing-usage").text, /163/);
  assert.match(get("routing-usage").text, /0\.0123/);
  assert.match(get("routing-usage").text, /routing.unpriced 1/);
  assert.match(get("memory-list").text, /memory.recalled/);
  assert.match(get("routing-candidates").children[0].text, /145/);
  assert.doesNotMatch(get("routing-candidates").children[0].text, /912/);
  assert.match(get("routing-candidates").children[1].text, /912/);
  assert.equal(get("routing-balanced").disabled, true);
  const select = get("routing-mode");
  select.value = "deep";
  await select.emit("change");
  assert.equal(select.value, "deep");
  select.value = "fast";
  await select.emit("change");
  assert.equal(select.value, "deep");
  assert.match(get("routing-status").text, /routing.error/);
  assert.doesNotMatch(get("routing-status").text, /private-error-value/);
  assert.deepEqual(writes(), [{ sessionId: state.sessionId, mode: "deep" }, { sessionId: state.sessionId, mode: "fast" }]);
});

test("session switches discard late suggestions, mode changes and private drafts", async () => {
  let resolveMemory: (response: Response) => void;
  let resolveRoute: (response: Response) => void;
  const { state, ui, get } = await fixture((url, body) => {
    if (url.endsWith("?suggest=1")) return new Promise(resolve => { resolveMemory = resolve; });
    if (body?.mode === "deep") return new Promise(resolve => { resolveRoute = resolve; });
    if (url.endsWith("sessionId=second")) return Response.json(routing({
      configured: false, last: undefined, candidates: [], history: [], recalledIds: [],
    }));
    return undefined;
  });
  get("memory-content").value = "first private draft";
  get("memory-recall").checked = true;
  const suggest = get("memory-suggest").emit("click");
  const mode = get("routing-mode");
  mode.value = "deep";
  const change = mode.emit("change");
  state.sessionId = "second";
  await ui.sessionChanged();
  resolveMemory!(Response.json({ records: [], suggestions: [suggestion] }));
  resolveRoute!(Response.json(routing({ mode: "deep" })));
  await Promise.all([suggest, change]);
  assert.equal(get("memory-content").value, "");
  assert.equal(get("memory-recall").checked, false);
  assert.equal(get("memory-suggestions").hidden, true);
  assert.equal(mode.disabled, true);
  assert.equal(mode.value, "auto");
  assert.doesNotMatch(get("routing-last").text, /small/);
  assert.doesNotMatch(get("memory-list").text, /memory.recalled/);
});

test("explicitly pinned models cannot be changed by synthetic selector events", async () => {
  const { get, writes } = await fixture((url) => url.includes("?sessionId=")
    ? Response.json(routing({ pinned: true })) : undefined);
  const select = get("routing-mode");
  assert.equal(select.disabled, true);
  select.value = "fast";
  await select.emit("change");
  assert.deepEqual(writes(), []);
  assert.equal(select.value, "auto");
});

test("a refreshed turn explains the tier and does not present unknown usage as zero cost", async () => {
  let snapshot = routing({
    budget: { requests: 1, tokens: 0, estimatedCostUsd: 0, unpricedRequests: 0, unknownUsageRequests: 1 },
  });
  const { get, ui } = await fixture(url => url.startsWith("/api/model-routing?") ? Response.json(snapshot) : undefined);
  assert.match(get("routing-usage").text, /routing.unknown 1/);
  assert.doesNotMatch(get("routing-usage").text, /routing.cost|usage.tokens 0/);
  snapshot = routing({
    last: { tier: "deep", profile: "shared", provider: "example", model: "large", reason: "price", complexity: "complex" },
    budget: { requests: 2, tokens: 7, estimatedCostUsd: 0.000009, unpricedRequests: 0, unknownUsageRequests: 1,
      limits: { maxTokens: 500, maxCostUsd: 0.5 } },
    recalledIds: [],
  });
  await ui.refreshRouting();
  assert.match(get("routing-last").text, /large/);
  assert.match(get("routing-reason").text, /routing.complexity.complex/);
  assert.match(get("routing-reason").text, /routing.reason.price/);
  assert.match(get("routing-usage").text, /0\.000009/);
  assert.match(get("routing-usage").text, /500/);
  assert.match(get("routing-usage").text, /0\.5/);
  assert.doesNotMatch(get("memory-list").text, /memory.recalled/);
});

test("an invalid routing response cannot erase the last known snapshot or render arbitrary labels", async () => {
  let broken = false;
  const { ui, get } = await fixture(url => broken && url.startsWith("/api/model-routing?")
    ? Response.json(routing({ candidates: [null], budget: { requests: "private-error" } })) : undefined);
  broken = true;
  await ui.refreshRouting();
  assert.match(get("routing-status").text, /routing.error/);
  assert.match(get("routing-candidates").text, /small/);
  assert.doesNotMatch(get("routing-usage").text, /private-error/);
});

test("routing compares real case scores, links to the exact report and rolls back a refused change", async () => {
  const runId = "eval-01234567-89ab-4def-afed-0123456789ab";
  const last = {
    tier: "deep", profile: "expert", provider: "example", model: "large", reason: "evaluation",
    evaluation: { category: "refactor", status: "selected", winner: "example/large",
      comparisons: [{ runId, updatedAt: "2026-12-23T10:00:00.000Z", opponent: "example/small", passed: 2, otherPassed: 1, total: 2 }] },
  };
  const { get, state, opened, writes, ui } = await fixture((url, body) => {
    if (!url.startsWith("/api/model-routing")) return;
    if (body?.useEvaluations === false) return Response.json({ error: "private-failure" }, { status: 409 });
    return Response.json(routing({ evaluationsAvailable: true, useEvaluations: !!body, ...(body ? { last } : {}) }));
  });
  const toggle = get("routing-use-evaluations");
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, false);
  toggle.checked = true;
  await toggle.emit("change");
  assert.match(get("routing-reason").text, /routing.reason.evaluation/);
  const view = get("routing-evidence");
  assert.match(view.text, /example\/large.*2\/2/);
  assert.match(view.text, /example\/small.*1\/2/);
  assert.match(view.text, /2026-12-23/);
  state.language = "zh";
  ui.render();
  assert.match(view.text, /zh routing.eval.refactor/);
  await view.all("button")[0].emit("click");
  assert.deepEqual(opened, [{ runId }]);
  toggle.checked = false;
  await toggle.emit("change");
  assert.equal(toggle.checked, true);
  assert.match(get("routing-status").text, /routing.error/);
  assert.deepEqual(writes(), [true, false].map(useEvaluations => ({ sessionId: "first", useEvaluations })));
});

test("missing evidence can prepare the matching category, while pinned sessions reject synthetic toggles", async () => {
  const status = routing({
    useEvaluations: true, evaluationsAvailable: true,
    candidates: ["a", "b"].map(model => ({ profile: model, provider: "demo", model, tier: "balanced" })),
    last: { tier: "balanced", reason: "price", evaluation: { category: "bugfix", status: "unjudged", comparisons: [] } },
  });
  const { get, ui, opened, writes } = await fixture(url => url.startsWith("/api/model-routing") ? Response.json(status) : undefined);
  const view = get("routing-evidence");
  assert.match(view.text, /routing.eval.unjudged/);
  await view.all("button")[0].emit("click");
  assert.deepEqual(opened, [{ category: "bugfix", effort: "balanced", labels: ["demo/a", "demo/b"] }]);
  status.pinned = true;
  await ui.refreshRouting();
  const toggle = get("routing-use-evaluations");
  assert.equal(toggle.disabled, true);
  toggle.checked = false;
  await toggle.emit("change");
  assert.deepEqual(writes(), []);
});

test("an evaluation preference stays checked during the write and rolls back only after a rejection", async () => {
  let release!: (response: Response) => void;
  const { get, ui, state } = await fixture((url, body) => {
    if (!url.startsWith("/api/model-routing")) return;
    if (body) return new Promise<Response>(resolve => { release = resolve; });
    return Response.json(routing({ evaluationsAvailable: true, useEvaluations: false }));
  });
  const input = get("routing-use-evaluations");
  input.checked = true;
  const change = input.emit("change");
  state.language = "zh";
  ui.render();
  assert.equal(input.disabled, true);
  assert.equal(input.checked, true);
  release(Response.json({}, { status: 409 }));
  await change;
  assert.equal(input.checked, false);
  assert.equal(input.disabled, false);
});

test("a draft preview is local to its session and clears on typing, close or a stale response", async () => {
  const routing = { tier: "deep", model: "forecast", provider: "demo", reason: "price", estimatedRequestCostUsd: 0.00021 };
  let late!: (response: Response) => void;
  const { ui, state, get, writes } = await fixture((_, body) => {
    if (body?.preview === "second") return new Promise(resolve => { late = resolve; });
    if (body?.preview) return Response.json({ preview: true, routing });
  });
  const button = get("routing-preview");
  assert.equal(button.disabled, true);
  state.draft = "Refactor the login flow";
  ui.draftChanged();
  assert.equal(button.disabled, false);
  await button.emit("click");
  assert.match(get("routing-last").text, /forecast/);
  assert.match(get("routing-choice-title").text, /routing.previewTitle/);
  assert.match(get("routing-preview-cost").text, /0\.00021/);
  assert.doesNotMatch(get("routing-usage").text, /0\.00021/);
  await get("routing-preview-close").emit("click");
  assert.match(get("routing-last").text, /small/);
  await button.emit("click");
  state.draft = "second";
  ui.draftChanged();
  assert.match(get("routing-last").text, /small/);
  const pending = button.emit("click");
  state.draft = "third";
  ui.draftChanged();
  late(Response.json({ preview: true, routing }));
  await pending;
  assert.match(get("routing-last").text, /small/);
  assert.equal(get("routing-preview-close").hidden, true);
  assert.deepEqual(writes(), ["Refactor the login flow", "Refactor the login flow", "second"]
    .map(preview => ({ sessionId: "first", preview })));
  await button.emit("click");
  state.sessionId = "different";
  await ui.sessionChanged();
  assert.doesNotMatch(get("routing-last").text, /forecast/);
});

test("a non-decisive comparison explains the output cap and opens the matching report without dispatching", async () => {
  const runId = "eval-11234567-89ab-4def-afed-0123456789ab";
  const { get, opened, writes } = await fixture(url => !url.startsWith("/api/model-routing") ? undefined : Response.json(routing({
    evaluationsAvailable: true, useEvaluations: true,
    last: { tier: "deep", reason: "configured", evaluation: {
      status: "unjudged", category: "refactor", comparisons: [],
      reference: { runId, outputLimited: true },
    } },
  })));
  const view = get("routing-evidence");
  assert.match(view.text, /routing.eval.outputLimited/);
  const button = view.all("button").find(b => b.text.includes("routing.eval.report"));
  assert.ok(button);
  await button.emit("click");
  assert.deepEqual(opened, [{ runId }]);
  assert.deepEqual(writes(), []);
});

test("configured task tiers are visible and explain the selected tier without implying a score", async () => {
  const { get, state, ui } = await fixture(url => url.startsWith("/api/model-routing") ? Response.json(routing({
    taskTiers: { refactor: "fast" },
    last: { complexity: "task-tier", task: "refactor", tier: "fast", model: "local", reason: "price" },
  })) : undefined);
  assert.match(get("routing-task-tiers").text, /routing.task.refactor.*routing.fast/);
  assert.match(get("routing-reason").text, /routing.complexity.task-tier.*routing.task.refactor/);
  assert.equal(get("routing-evidence").hidden, true);
  state.language = "zh";
  ui.render();
  assert.match(get("routing-task-tiers").text, /zh routing.task.refactor/);
});
