import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const modulePath = "../public/run-workspace.js";
const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");

class Element {
  value = ""; textContent = ""; className = ""; id = ""; checked = false; disabled = false; hidden = false;
  open = false; scrollLeft = 0; scrollTop = 0; children: Element[] = []; dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  events = new Map<string, (event: any) => unknown>();
  readonly tag: string;
  constructor(tag: string) { this.tag = tag; }
  set innerHTML(_: string) { throw new Error("Unsafe rendering"); }
  setAttribute(key: string, value: string) { this.attributes[key] = String(value); }
  addEventListener(key: string, fn: (event: any) => unknown) { this.events.set(key, fn); }
  emit(key: string) { return this.events.get(key)?.({ target: this, preventDefault() {}, stopPropagation() {} }); }
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.children = nodes; }
  showModal() { this.open = true; }
  close() { this.open = false; this.emit("close"); }
  focus() {}
  get text(): string { return this.hidden ? "" : [this.textContent, ...this.children.map(child => child.text)].join(" "); }
  querySelector(tag: string) { return this.all(tag)[0]; }
  all(tag: string): Element[] {
    return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.all(tag)]);
  }
}

const models = [{ id: "default", label: "Local" }, { id: "other", label: "Alternate" }];
const cases = [
  { id: "merge-ranges", title: "Merge ranges", titleZh: "合并区间", description: "Join touching intervals", descriptionZh: "合并相邻区间", category: "bugfix" },
  { id: "ordering", title: "Ordering", titleZh: "排序", description: "Sort a table", descriptionZh: "表格排序", category: "feature" },
];
const teamId = "team-01234567-89ab-4def-afed-0123456789ab";
const otherId = "team-11234567-89ab-4def-afed-0123456789ab";
const evalId = "eval-01234567-89ab-4def-afed-0123456789ab";
const timing = { startedAt: "2026-12-19T01:00:00Z", updatedAt: "2026-12-19T01:00:03Z", durationMs: 3000 };
const task = {
  id: "task-1", role: "architect", dependsOn: [], status: "completed", attempts: 1, durationMs: 1050,
  model: "example-mini", provider: "demo", tokens: 412, costUsd: 0.021, conflicts: 0, changedFiles: 0, validation: null,
};
const team = {
  ...timing, runId: teamId, source: "desktop", status: "running", total: 3, completed: 1, finished: 1,
  conflicts: 2, mergeable: false, tokens: 521, costUsd: null, canCancel: true,
  tasks: [
    { ...task, id: "task-3", dependsOn: ["task-1", "task-2"], status: "blocked", role: "reviewer", conflicts: 2 },
    task, { ...task, id: "task-2", role: "tester", status: "running" },
  ],
  outputs: [{ taskId: "task-1", text: "<img src=x onerror=bad()>\nArchitecture plan" }],
};
const historical = { ...team, runId: otherId, source: "cli", status: "review", canCancel: false, outputs: [], merge: "conflict" };
const report = {
  status: "completed", total: 2, completed: 2, passed: 1, firstPass: 0, successRate: 0.5, firstPassRate: 0,
  regressions: 1, attempts: 3, totalTokens: 143, unknownUsage: 1, durationMs: 1500, costUsd: 0.001,
  results: [
    { id: "merge-ranges", category: "bugfix", status: "passed", attempts: 2, passedChecks: 3, totalChecks: 3,
      regressions: 0, totalTokens: 112, unknownUsage: 0, durationMs: 1300 },
    { id: "ordering", category: "feature", status: "failed", attempts: 1, passedChecks: 2, totalChecks: 3,
      regressions: 1, totalTokens: 31, unknownUsage: 1, durationMs: 200, reason: "regression" },
  ],
};
const evaluation = {
  ...timing, runId: evalId, status: "completed", canCancel: false, caseIds: cases.map(c => c.id), maxAttempts: 2,
  models: [{ ...models[0], report }, { ...models[1], report: { ...report, totalTokens: 157, costUsd: null } }],
};

async function fixture(handle: (url: string, method: string) => Response | Promise<Response> | undefined = () => undefined) {
  const nodes = new Map<string, Element>();
  for (const match of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="((?:runs|team|coding-evals|eval)-[^"]+)"[^>]*>/gu)) {
    const node = new Element(match[1]);
    node.id = match[2];
    node.hidden = /\bhidden\b/.test(match[0]);
    nodes.set(node.id, node);
  }
  const get = (id: string) => { assert.ok(nodes.has(id), "Missing control " + id); return nodes.get(id)!; };
  assert.equal(get("runs-dialog").tag, "dialog");
  const { createRunWorkspace, runLabels } = await import(modulePath);
  const calls: any[] = [];
  const notices: string[] = [];
  const downloads: any[] = [];
  const state = { confirm: false, language: "en" };
  let poll: (() => Promise<void>) | undefined;
  let delay = 0;
  const documentRef = Object.assign(new Element("document"), { createElement: (tag: string) => new Element(tag), getElementById: get });
  const ui = createRunWorkspace({
    documentRef,
    getLanguage: () => state.language,
    confirmAction: (message: string) => { notices.push(message); return state.confirm; },
    download: (data: Blob, filename: string) => downloads.push({ data, filename }),
    schedule: (fn: () => Promise<void>, ms: number) => { poll = fn; delay = ms; return 1; },
    unschedule: () => { poll = undefined; delay = 0; },
    fetcher: async (path: string, init: any = {}) => {
      const method = init.method || "GET";
      calls.push({ path, method, body: init.body ? JSON.parse(init.body) : undefined });
      const custom = handle(path, method);
      if (custom) return custom;
      if (method !== "GET") return Response.json({ runId: path.includes("team-board") ? teamId : evalId }, { status: method === "POST" ? 202 : 200 });
      if (path.endsWith("/report")) return Response.json({ metadata: "safe" });
      return Response.json(path === "/api/team-board" ? { models, runs: [team, historical] } : { models, cases, runs: [evaluation] });
    },
  });
  return { get, ui, calls, notices, downloads, state, poll: () => poll, delay: () => delay, documentRef, runLabels };
}

test("the conversation launches a real, lazily loaded dependency board with accessible per-task details", async () => {
  const { get, calls, poll, state, ui } = await fixture();
  assert.equal(calls.length, 0);
  await get("team-board-open").emit("click");
  assert.equal(get("runs-dialog").open, true);
  assert.equal(calls[0].path, "/api/team-board");
  const view = get("runs-results");
  const cards = view.all("details");
  assert.equal(cards.length, 3);
  assert.match(cards[0].text, /Architect/i);
  assert.match(cards[1].text, /Tester/i);
  assert.match(cards[2].text, /Reviewer/i);
  assert.match(cards[2].text, /task-1.*task-2/);
  assert.match(cards[2].text, /conflict/i);
  assert.match(cards[0].text, /example-mini/);
  assert.match(cards[0].text, /<img src=x/);
  assert.equal(view.all("img").length, 0);
  assert.match(view.text, /521/);
  assert.doesNotMatch(view.text, /\$0\.00(?:\s|$)/);
  cards[0].open = true;
  cards[0].all("pre")[0].scrollTop = 20;
  view.scrollTop = 44;
  await poll()!();
  assert.equal(view.all("details")[0].open, true);
  assert.equal(view.all("pre")[0].scrollTop, 20);
  assert.equal(view.scrollTop, 44);
  await get("runs-evals").emit("click");
  await get("runs-team").emit("click");
  assert.equal(view.all("details")[0].open, true);
  assert.equal(view.all("pre")[0].scrollTop, 20);
  assert.equal(view.scrollTop, 44);
  state.language = "zh";
  ui.render();
  assert.match(view.text, /架构/);
  get("runs-dialog").close();
  assert.equal(poll(), undefined);
});

test("selection survives polling and reopening, and an external run cannot be cancelled", async () => {
  const { get, poll, calls } = await fixture();
  await get("team-board-open").emit("click");
  await get("runs-history").all("button")[1].emit("click");
  assert.match(get("runs-results").text, /CLI/);
  assert.equal(get("runs-cancel").hidden, true);
  await get("runs-cancel").emit("click");
  assert.equal(calls.length, 1);
  await poll()!();
  assert.match(get("runs-results").text, /CLI/);
  assert.doesNotMatch(get("runs-results").text, /Architecture plan/);
  get("runs-dialog").close();
  await get("team-board-open").emit("click");
  assert.match(get("runs-results").text, /CLI/);
  await get("runs-history").all("button")[0].emit("click");
  await get("runs-cancel").emit("click");
  assert.ok(calls.some(call => call.method === "DELETE" && call.path === "/api/team-board/" + teamId));
});

test("a read-only plan sends only the requested text and model once after explicit confirmation", async () => {
  let started = false;
  const { get, state, calls, notices } = await fixture((path, method) => {
    if (method === "POST") started = true;
    if (method === "GET" && path === "/api/team-board" && !started) return Response.json({ models, runs: [] });
  });
  await get("team-board-open").emit("click");
  const prompt = get("team-prompt");
  prompt.value = "  Plan a parser migration  ";
  await prompt.emit("input");
  get("team-model").value = "other";
  await get("team-form").emit("submit");
  assert.equal(calls.filter(call => call.method === "POST").length, 0);
  assert.match(notices[0], /Alternate/);
  state.confirm = true;
  await Promise.all([get("team-form").emit("submit"), get("team-form").emit("submit")]);
  assert.deepEqual(calls.filter(call => call.method === "POST").map(call => call.body),
    [{ prompt: "Plan a parser migration", modelId: "other", confirm: true }]);
  assert.equal(prompt.value, "");
  assert.equal(get("runs-cancel").hidden, false);
});

test("evaluation compares two distinct configured models and only selected cases with bounded attempts", async () => {
  const { get, calls, state, notices } = await fixture();
  await get("coding-evals-open").emit("click");
  state.confirm = true;
  const inputs = get("eval-cases").all("input");
  assert.equal(inputs.length, 2);
  inputs[0].checked = false;
  await inputs[0].emit("change");
  inputs[1].checked = true;
  await inputs[1].emit("change");
  get("eval-compare").value = "default";
  await get("eval-form").emit("submit");
  get("eval-compare").value = "other";
  get("eval-attempts").value = "4";
  await get("eval-form").emit("submit");
  assert.equal(notices.length, 0);
  get("eval-attempts").value = "2";
  await get("eval-form").emit("submit");
  assert.deepEqual(calls.filter(call => call.method === "POST").map(call => call.body),
    [{ modelIds: ["default", "other"], caseIds: ["ordering"], maxAttempts: 2, confirm: true }]);
  assert.match(notices[0], /Alternate/);
  assert.match(notices[0], /Ordering/);
});

test("finished reports show real comparative outcomes, diagnostics and a capability-fetched download", async () => {
  const { get, downloads, calls } = await fixture();
  await get("coding-evals-open").emit("click");
  const report = get("runs-results");
  for (const pattern of [/Local/, /Alternate/, /50%/, /143/, /157/, /Regression/i, /2\s*\/\s*3/, /Merge ranges/]) {
    assert.match(report.text, pattern);
  }
  await get("runs-export").emit("click");
  assert.ok(calls.some(call => call.path === "/api/coding-evals/" + evalId + "/report"));
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].filename, /\.json$/);
  assert.deepEqual(JSON.parse(await downloads[0].data.text()), { metadata: "safe" });
});

test("queued and running evaluations cannot claim final pass rates or export incomplete results", async () => {
  const active = { ...evaluation, status: "running", canCancel: true, models: [
    { ...models[0], report: { ...report, status: "running", passed: 0, successRate: 0, results: [] } },
    { ...models[1], report: { ...report, status: "queued", completed: 0, passed: 0, successRate: 0, results: [] } },
  ] };
  const { get, calls, downloads, poll } = await fixture((path, method) =>
    path === "/api/coding-evals" && method === "GET" ? Response.json({ models, cases, runs: [active] }) : undefined);
  await get("coding-evals-open").emit("click");
  assert.doesNotMatch(get("runs-results").text, /0%|\$0\.00/);
  assert.ok(poll());
  assert.equal(get("runs-export").hidden, true);
  await get("runs-export").emit("click");
  assert.equal(downloads.length, 0);
  await get("runs-cancel").emit("click");
  assert.ok(calls.some(call => call.method === "DELETE" && call.path === "/api/coding-evals/" + evalId));
});

test("a late board response cannot replace the new selection and raw errors stay hidden", async () => {
  let resolve: (value: Response) => void;
  let fail = false;
  const { get } = await fixture(path => {
    if (path === "/api/team-board") return new Promise(done => { resolve = done; });
    if (fail) return Response.json({ message: "private-logs" }, { status: 500 });
  });
  const old = get("team-board-open").emit("click");
  await get("runs-evals").emit("click");
  resolve!(Response.json({ models, runs: [team] }));
  await old;
  assert.match(get("runs-results").text, /Merge ranges/);
  assert.doesNotMatch(get("runs-results").text, /Architecture plan/);
  fail = true;
  await get("runs-refresh").emit("click");
  assert.match(get("runs-status").text, /refresh|retry/i);
  assert.doesNotMatch(get("runs-status").text, /private-logs/);
});

test("a new project previews selected real cases and models without displaying invented scores", async () => {
  const { get, ui, state, calls } = await fixture(() => Response.json({ models, cases, runs: [] }));
  await get("coding-evals-open").emit("click");
  const content = get("runs-results");
  assert.match(content.text, /Join touching intervals/);
  assert.doesNotMatch(content.text, /Sort a table|0%|\$0\.00/);
  get("eval-all").checked = true;
  await get("eval-all").emit("change");
  get("eval-compare").value = "other";
  await get("eval-compare").emit("change");
  assert.match(content.text, /Sort a table/);
  assert.match(content.text, /Alternate/);
  state.language = "zh";
  ui.render();
  assert.match(content.text, /合并相邻区间/);
  assert.match(content.text, /表格排序/);
  assert.equal(calls.length, 1);
});

test("the project capability accompanies only the exact run list and valid report reads", async () => {
  const window = {
    location: new URL("http://127.0.0.1:5050/"),
    fetch: async (_url: string, init?: RequestInit) => new Headers(init?.headers).get("x-dev-agent-capability"),
  };
  const document = { querySelector: () => ({ getAttribute: () => "test-capability" }) };
  const start = html.indexOf("const desktopCapabilityToken");
  runInNewContext(html.slice(start, html.indexOf("const messages =", start)), { document, window, URL, Request, Headers });
  const report = "/api/coding-evals/" + evalId + "/report";
  for (const path of ["/api/team-board", "/api/coding-evals", report]) {
    assert.equal(await window.fetch(path), "test-capability");
  }
  for (const path of ["/api/team-board/fake", report + "/extra", report.replace(evalId, "eval-" + "a".repeat(36)),
    "https://outside.invalid" + report]) {
    assert.equal(await window.fetch(path), null);
  }
});

test("an empty model catalog and a refused budget explain why a plan cannot start without clearing the brief", async () => {
  let configured = false;
  const { get, state } = await fixture((_, method) => method === "GET"
    ? Response.json({ models: configured ? models : [], runs: [] })
    : Response.json({ code: "budget-unavailable", message: "private-error" }, { status: 409 }));
  await get("team-board-open").emit("click");
  assert.equal(get("team-start").disabled, true);
  assert.match(get("runs-status").text, /configure.*model/i);
  configured = true;
  await get("runs-refresh").emit("click");
  state.confirm = true;
  get("team-prompt").value = "Review concurrency";
  await get("team-form").emit("submit");
  assert.match(get("runs-status").text, /budget/i);
  assert.doesNotMatch(get("runs-status").text, /private-error/);
  assert.equal(get("team-prompt").value, "Review concurrency");
});

test("the final proposal opens when review finishes without forcing it open on every refresh", async () => {
  let done = false;
  const { get, poll, delay } = await fixture(() => done ? Response.json({ models, runs: [{
    ...team, status: "review", canCancel: false, finished: 3, completed: 3,
    tasks: team.tasks.map(item => ({ ...item, status: "completed" })),
    outputs: [{ taskId: "task-3", text: "Final synthesis" }],
  }] }) : undefined);
  await get("team-board-open").emit("click");
  done = true;
  await poll()!();
  const reviewer = get("runs-results").all("details")[2];
  assert.equal(reviewer.open, true);
  assert.match(reviewer.text, /Final synthesis/);
  reviewer.open = false;
  await get("runs-refresh").emit("click");
  assert.equal(get("runs-results").all("details")[2].open, false);
  assert.ok(delay() >= 6000 && delay() <= 8000);
});

test("a cancelled case and missing usage never appear as a measured zero score or cost", async () => {
  const cancelled = { ...report.results[0], status: "cancelled", attempts: 1, passedChecks: 0,
    reason: "cancelled", unknownUsage: 1, totalTokens: 0 };
  const partial = { ...report, status: "cancelled", attempts: 1, unknownUsage: 1, totalTokens: 0,
    completed: 0, passed: 0, results: [cancelled], costUsd: null };
  const { get } = await fixture(() => Response.json({ models: [models[0]], cases,
    runs: [{ ...evaluation, status: "cancelled", models: [{ ...models[0], report: partial }] }] }));
  await get("coding-evals-open").emit("click");
  const view = get("runs-results");
  assert.match(view.text, /Usage incomplete/);
  assert.doesNotMatch(view.text, /0%|Tokens\s+0|\$0\.00/);
  assert.equal(get("eval-compare").disabled, true);
  assert.equal(get("runs-export").hidden, false);
});

test("idle polling finds new CLI tasks without disturbing the selected result, brief or scroll position", async () => {
  let active = false;
  const { get, poll, delay, documentRef, calls } = await fixture(() => Response.json({
    models, runs: active ? [{ ...team, source: "cli", canCancel: false }, historical] : [historical],
  }));
  await get("team-board-open").emit("click");
  assert.ok(delay() >= 6000 && delay() <= 8000);
  const card = get("runs-results").all("details")[0];
  card.open = true;
  get("runs-results").scrollTop = 125;
  get("team-prompt").value = "Keep this draft";
  get("team-model").value = "other";
  active = true;
  await poll()!();
  assert.equal(delay(), 1500);
  assert.equal(get("runs-history").all("button").length, 2);
  assert.equal(get("runs-history").all("button")[1].attributes["aria-current"], "true");
  assert.equal(get("runs-results").all("details")[0], card);
  assert.equal(get("runs-results").scrollTop, 125);
  assert.equal(get("team-prompt").value, "Keep this draft");
  assert.equal(get("team-model").value, "other");
  const queued = poll()!;
  documentRef.hidden = true;
  await documentRef.emit("visibilitychange");
  assert.equal(poll(), undefined);
  await queued();
  assert.equal(calls.length, 2);
  documentRef.hidden = false;
  await documentRef.emit("visibilitychange");
  assert.equal(calls.length, 3);
  get("runs-dialog").close();
  await documentRef.emit("visibilitychange");
  assert.equal(calls.length, 3);
  assert.equal(poll(), undefined);
});

test("a remote evaluation is visible without controlling or blocking a new confirmed local evaluation", async () => {
  let foreign = false;
  const { get, poll, delay, calls, notices } = await fixture((path, method) => {
    if (method === "GET") return Response.json({ models, cases, runs: foreign
      ? [{ ...evaluation, status: "running", canCancel: false }] : [] });
  });
  await get("coding-evals-open").emit("click");
  assert.ok(delay() >= 6000 && delay() <= 8000);
  get("eval-all").checked = true;
  await get("eval-all").emit("change");
  get("eval-compare").value = "other";
  get("eval-attempts").value = "2";
  foreign = true;
  await poll()!();
  assert.match(get("runs-results").text, /another process/i);
  assert.equal(get("runs-cancel").hidden, true);
  assert.equal(get("eval-start").disabled, false);
  assert.equal(get("eval-all").checked, true);
  assert.equal(get("eval-compare").value, "other");
  assert.equal(get("eval-attempts").value, "2");
  await get("eval-form").emit("submit");
  assert.match(notices[0], /another process/i);
  assert.ok(!calls.some(call => call.method !== "GET"));
});

test("an unsaved result is clearly marked on the selected run and history in either language", async () => {
  const { get, ui, state } = await fixture(path => Response.json(path === "/api/team-board"
    ? { models, runs: [{ ...historical, persisted: false }] }
    : { models, cases, runs: [{ ...evaluation, persisted: false }] }));
  await get("team-board-open").emit("click");
  assert.match(get("runs-results").text, /history was not saved/i);
  assert.match(get("runs-history").text, /unsaved/i);
  await get("runs-evals").emit("click");
  assert.match(get("runs-results").text, /history was not saved/i);
  state.language = "zh";
  ui.render();
  assert.match(get("runs-results").text, /仅当前窗口可用，历史未保存/);
  assert.match(get("runs-history").text, /未保存/);
});

test("provider and sandbox failures are unscored per case and disclosed in the overall rate", async () => {
  const reasons = ["provider-timeout", "provider-error", "sandbox-unavailable", "incorrect"];
  const results = reasons.map((reason, i) => ({
    ...report.results[1], id: "problem-" + i, passedChecks: 0, totalChecks: 6, regressions: 0, reason,
  }));
  const mixed = { ...evaluation, caseIds: results.map(item => item.id), models: [{ ...models[0], report: {
    ...report, completed: 4, total: 4, results, passed: 0, regressions: 0, successRate: 0,
  } }] };
  const { get, state, ui } = await fixture(() => Response.json({ models, cases, runs: [mixed] }));
  await get("coding-evals-open").emit("click");
  const content = get("runs-results");
  for (const row of content.all("td").slice(0, 3)) {
    assert.match(row.text, /unscored/i);
    assert.doesNotMatch(row.text, /0\s*\/\s*6|0%/);
  }
  assert.match(content.all("td")[3].text, /0\s*\/\s*6/);
  assert.match(content.text, /3 unscored/i);
  assert.match(content.text, /end-to-end/i);
  assert.match(content.text, /include/i);
  state.language = "zh";
  ui.render();
  assert.match(content.text, /3 题未能判定/);
  assert.match(content.text, /端到端/);
});

test("requested effort is confirmed separately from model choice and history shows the recorded effort", async () => {
  const { get, calls, notices, state, ui } = await fixture((_, method) => {
    if (method === "GET") return Response.json({ models, cases, runs: [{ ...evaluation, effort: "fast" }] });
  });
  await get("coding-evals-open").emit("click");
  assert.match(get("runs-results").text, /Effort.*Fast/);
  const effort = get("eval-effort");
  assert.equal(effort.value, "balanced");
  get("eval-compare").value = "other";
  state.confirm = true;
  effort.value = "other";
  await get("eval-form").emit("submit");
  assert.equal(notices.length, 0);
  effort.value = "deep";
  await effort.emit("change");
  await get("eval-form").emit("submit");
  assert.deepEqual(calls.filter(call => call.method === "POST").map(call => call.body),
    [{ modelIds: ["default", "other"], caseIds: ["merge-ranges"], maxAttempts: 1, effort: "deep", confirm: true }]);
  assert.match(notices[0], /Effort.*Deep/);
  assert.match(notices[0], /supported models/i);
  assert.match(get("runs-results").text, /Effort.*Fast/);
  state.language = "zh";
  ui.render();
  assert.match(get("runs-results").text, /推理强度.*快速/);
});

test("the board distinguishes bug repair success from overall score and explains missing retry evidence", async () => {
  const scored = { ...report, results: [report.results[0], { ...report.results[1], attempts: 2, retryFailure: "provider-timeout" }] };
  const run = { ...evaluation, models: [{ ...models[0], report: scored }] };
  const { get, state, ui } = await fixture(() => Response.json({ models, cases, runs: [run] }));
  await get("coding-evals-open").emit("click");
  assert.match(get("runs-results").text, /Bug fixes.*1\s*\/\s*1/iu);
  assert.match(get("runs-results").text, /previous score retained/iu);
  state.language = "zh";
  ui.render();
  assert.match(get("runs-results").text, /缺陷修复率.*100%/u);
  assert.match(get("runs-results").text, /保留上次评分/u);
});

test("a model with no adjudicated case has no measured accuracy or regression count", async () => {
  const results = report.results.map(row => ({
    ...row, attempts: 1, status: "failed", reason: "provider-timeout", passedChecks: 0, regressions: 0,
  }));
  const run = { ...evaluation, models: [{ ...models[0], report: {
    ...report, results, passed: 0, successRate: 0, firstPassRate: 0, regressions: 0, totalTokens: 0, unknownUsage: 2, costUsd: null,
  } }] };
  const { get, state, ui } = await fixture(() => Response.json({ models, cases, runs: [run] }));
  await get("coding-evals-open").emit("click");
  assert.match(get("runs-results").text, /unscored/i);
  assert.doesNotMatch(get("runs-results").text, /0%|Regressions\s+0|Bug fixes 0/);
  state.language = "zh";
  ui.render();
  assert.match(get("runs-results").text, /无可评分结果/);
});

test("routing opens the cited report, never a different one even when the cited run has expired", async () => {
  const second = "eval-11234567-89ab-4def-afed-0123456789ab";
  const { ui, get, calls } = await fixture(() => Response.json({ models, cases, runs: [evaluation, { ...evaluation, runId: second }] }));
  await ui.openEvaluation({ runId: second });
  assert.deepEqual(get("runs-history").all("button").map(item => item.attributes["aria-current"]), ["false", "true"]);
  get("runs-dialog").close();
  await ui.openEvaluation({ runId: "eval-21234567-89ab-4def-afed-0123456789ab" });
  assert.match(get("runs-status").text, /no longer|not available/i);
  assert.equal(get("runs-export").hidden, true);
  assert.ok(calls.every(call => call.method === "GET"));
});

test("prepare a matched comparison from routing without starting it or using a substitute model", async () => {
  const pair = [cases[0], { ...cases[0], id: "other-bug" }, cases[1]];
  const { ui, get, calls, state } = await fixture((_, method) =>
    method === "GET" ? Response.json({ models, cases: pair, runs: [evaluation] }) : undefined);
  const options = { category: "bugfix", effort: "deep", labels: ["Alternate", "Local"] };
  await ui.openEvaluation(options);
  assert.deepEqual(get("eval-cases").all("input").map(item => item.checked), [true, true, false]);
  assert.equal(get("eval-model").value, "other");
  assert.equal(get("eval-compare").value, "default");
  assert.equal(get("eval-effort").value, "deep");
  assert.ok(calls.every(call => call.method === "GET"));
  state.confirm = true;
  await get("eval-form").emit("submit");
  assert.deepEqual(calls.find(call => call.method === "POST").body, {
    modelIds: ["other", "default"], caseIds: ["merge-ranges", "other-bug"], maxAttempts: 1, effort: "deep", confirm: true,
  });
  get("runs-dialog").close();
  await ui.openEvaluation({ ...options, labels: ["Retired", "Local"] });
  assert.match(get("runs-status").text, /unavailable|not available/i);
  assert.equal(get("eval-start").disabled, true);
});

test("an exhausted generation budget explains missing code without claiming six checks failed", async () => {
  const limited = { ...report.results[1], id: "merge-ranges", reason: "output-limit", regressions: 0, passedChecks: 0, totalChecks: 6 };
  const run = { ...evaluation, models: [{ ...models[0], report: {
    ...report, total: 1, completed: 1, passed: 0, results: [limited],
  } }] };
  const { get, state, ui } = await fixture(() => Response.json({ models, cases, runs: [run] }));
  await get("coding-evals-open").emit("click");
  const first = get("runs-results").all("td")[0];
  assert.match(first.text, /unscored/i);
  assert.match(first.text, /output limit/i);
  assert.doesNotMatch(first.text, /0\s*\/\s*6/);
  state.language = "zh";
  ui.render();
  assert.match(get("runs-results").text, /输出上限/);
});

test("longer output is never silently selected and the confirmation includes the requested limit", async () => {
  const { state, get, notices, calls } = await fixture();
  await get("coding-evals-open").emit("click");
  const field = get("eval-extended-output");
  assert.equal(field.checked, false);
  field.checked = true;
  await field.emit("change");
  state.confirm = true;
  await get("eval-form").emit("submit");
  assert.match(notices[0], /4,?096/);
  assert.match(notices[0], /300/);
  assert.equal(calls.find(item => item.method === "POST").body.extendedOutput, true);
  assert.equal(field.checked, false);
  const current = get("runs-results").text;
  assert.doesNotMatch(current, /4,?096/);
});

test("repeat confirms only the selected report's exact limits and models and cannot submit a stale or unsigned replay", async () => {
  const saved = { ...evaluation, effort: "deep", maxOutputTokens: 4096, timeoutMs: 12345, repeatRevision: "a".repeat(64) };
  const { get, calls, notices, state, ui } = await fixture((_, method) => {
    if (method === "GET") return Response.json({ cases, models, runs: [saved] });
    return Response.json({ code: "stale-evaluation" }, { status: 409 });
  });
  await get("coding-evals-open").emit("click");
  const repeat = get("runs-repeat");
  assert.equal(repeat.disabled, false);
  assert.equal(repeat.hidden, false);
  get("eval-attempts").value = "3";
  await repeat.emit("click");
  assert.match(notices[0], /4,096/);
  assert.match(notices[0], /12\.345s/);
  assert.match(notices[0], /up to 8 attempts/);
  assert.match(notices[0], /Local.*Alternate/);
  assert.match(notices[0], /Deep/);
  assert.ok(!calls.some(call => call.method === "POST"));
  state.confirm = true;
  await repeat.emit("click");
  const posts = () => calls.filter(call => call.method === "POST");
  assert.deepEqual(posts().map(call => call.body), [{ confirm: true, repeatOf: evalId, revision: saved.repeatRevision }]);
  assert.match(get("runs-status").text, /report.*changed|refresh.*report/i);
  saved.repeatRevision = "";
  await get("runs-refresh").emit("click");
  await repeat.emit("click");
  assert.equal(posts().length, 1);
  await get("runs-team").emit("click");
  ui.render();
  assert.equal(repeat.hidden, true);
});

test("comparison shows changes next to the right model and links back to the baseline", async () => {
  const baselineId = "eval-11234567-89ab-4def-afed-0123456789ab";
  const current = {
    ...evaluation, repeatOf: baselineId, comparison: {
      status: "comparable", runId: evalId, baselineId, baselineAt: timing.startedAt,
      summary: { improved: 1, regressed: 1, unchanged: 1, unjudged: 1 },
      models: [
        { label: "Alternate", durationDeltaMs: -25, tokenDelta: null, cases: [
          { id: "merge-ranges", before: "passed", after: "passed", change: "unchanged" },
          { id: "ordering", before: "unjudged", after: "failed", change: "unjudged" },
        ] },
        { label: "Local", durationDeltaMs: 100, tokenDelta: 25, cases: [
          { id: "merge-ranges", before: "failed", after: "passed", change: "improved" },
          { id: "ordering", before: "passed", after: "failed", change: "regressed" },
        ] },
      ],
    },
  };
  const { get, ui, state, calls } = await fixture(() => Response.json({
    models, cases, runs: [current, { ...evaluation, runId: baselineId }],
  }));
  await get("coding-evals-open").emit("click");
  const view = get("runs-results");
  assert.match(view.text, /compared|baseline/i);
  assert.match(view.text, /\+100 ms.*\+25/);
  assert.match(view.text, /−25 ms.*—/);
  assert.match(view.all("td")[0].text, /improved/i);
  assert.match(view.all("td")[1].text, /unchanged/i);
  assert.match(view.all("td")[2].text, /regressed/i);
  assert.match(view.all("td")[3].text, /unjudged|not comparable/i);
  state.language = "zh";
  ui.render();
  assert.match(view.text, /进步/);
  assert.match(view.text, /退步/);
  await view.all("button").find(button => button.text.includes("查看基线")).emit("click");
  assert.equal(get("runs-history").all("button")[1].attributes["aria-current"], "true");
  assert.equal(calls.filter(call => call.method !== "GET").length, 0);
});

test("manual baseline selection explains mismatched limits without starting an evaluation or reusing a stale response", async () => {
  const base = { ...evaluation, runId: "eval-21234567-89ab-4def-afed-0123456789ab", maxOutputTokens: 1536 };
  const path = "/api/coding-evals?compare=" + base.runId + "," + evalId;
  let wait = false;
  let release!: (r: Response) => void;
  const result = { status: "incompatible", baselineId: base.runId, baselineAt: timing.startedAt,
    runId: evalId, differences: ["maxOutputTokens", "timeoutMs"] };
  const { get, calls, state, ui } = await fixture(url => {
    if (url === path) return wait ? new Promise(resolve => { release = resolve; }) : Response.json(result);
    if (url === "/api/coding-evals") return Response.json({ models, cases, runs: [evaluation, base] });
  });
  await get("coding-evals-open").emit("click");
  const select = get("eval-baseline");
  assert.equal(select.children.length, 2);
  select.value = base.runId;
  await select.emit("change");
  assert.equal(calls.at(-1).path, path);
  assert.match(get("runs-results").text, /output limit.*timeout/i);
  assert.doesNotMatch(get("runs-results").text, /improved|regressed/i);
  state.language = "zh";
  ui.render();
  assert.match(get("runs-results").text, /输出上限.*超时/);
  select.value = "";
  await select.emit("change");
  assert.doesNotMatch(get("runs-results").text, /无法比较成绩/);
  wait = true;
  select.value = base.runId;
  const pending = select.emit("change");
  await get("runs-team").emit("click");
  release(Response.json(result));
  await pending;
  assert.equal(get("eval-baseline-wrap").hidden, true);
  assert.doesNotMatch(get("runs-results").text, /无法比较成绩/);
  assert.ok(calls.every(call => call.method === "GET"));
});

test("on narrow screens a selected history item scrolls into view only on user navigation", async () => {
  const { get, ui, documentRef, poll } = await fixture();
  Object.assign(documentRef, { defaultView: { matchMedia: () => ({ matches: true }) } });
  let revealed = 0;
  Object.assign(get("runs-main"), { scrollIntoView: () => { revealed++; } });
  await get("coding-evals-open").emit("click");
  assert.equal(revealed, 0);
  await get("runs-history").all("button")[0].emit("click");
  assert.equal(revealed, 1);
  await poll()!();
  assert.equal(revealed, 1);
  get("runs-dialog").close();
  await ui.openEvaluation({ runId: evalId });
  assert.equal(revealed, 2);
  await poll()!();
  assert.equal(revealed, 2);
});
