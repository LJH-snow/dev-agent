import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL, fileURLToPath } from "node:url";
const load = (name: string) => import(pathToFileURL(fileURLToPath(new URL("../public/" + name + ".js", import.meta.url))).href);

function surface() {
  const nodes = new Map<string, any>();
  const getElementById = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, { value: "", dataset: {}, textContent: "", addEventListener() {} });
    return nodes.get(id);
  };
  return { getElementById };
}

test("Issue UI requires confirmation, activates the isolated worktree and submits a plan once", async () => {
  const { createIssueUI } = await load("github-issue-ui");
  const documentRef = surface();
  const node = documentRef.getElementById;
  const url = "https://github.com/acme/example/issues/1";
  node("issue-url").value = url;
  const headSha = "b".repeat(40);
  const sessionId = "task-abc-123";
  let active = "desktop-default";
  let confirmed = false;
  const submitted: unknown[] = [];
  const ui = createIssueUI({
    documentRef, translate: (key: string) => key, getSessionId: () => active,
    confirmAction: () => confirmed, activateSession: async (id: string) => { active = id; ui.sessionChanged(); },
    enqueue: (...args) => { submitted.push(args); return true; },
    fetcher: async (path: string, options) => {
      const body = JSON.parse(options.body);
      if (path.endsWith("preview") && body.url === url) {
        return Response.json({ headSha, previewId: "preview", snapshot: { target: { url }, readOnly: true,
          state: "open", title: "Test", body: "<img src=x>", truncated: false } });
      }
      if (!confirmed || body.previewId !== "preview" || body.confirm !== true) return new Response(null, { status: 400 });
      return Response.json({ sessionId, headSha, issueUrl: url, mode: "plan", prompt: "Plan #1", issuePlanId: "plan-id" });
    },
  });
  await ui.load();
  assert.equal(node("issue-body").textContent, "<img src=x>");
  assert.equal(node("issue-start").disabled, false);
  await ui.start();
  assert.equal(active, "desktop-default");
  assert.equal(submitted.length, 0);
  confirmed = true;
  node("issue-analysis").checked = true;
  await Promise.all([ui.start(), ui.start()]);
  assert.deepEqual(submitted, [[sessionId, "Plan #1", "plan", { issuePlanId: "plan-id", analyzeIssue: true }]]);
  assert.equal(node("issue-start").disabled, true);
  assert.equal(node("issue-body").textContent, "");
});

test("Issue UI ignores stale previews when a user edits the URL during a load", async () => {
  const { createIssueUI } = await load("github-issue-ui");
  const documentRef = surface();
  const node = documentRef.getElementById;
  const url = "https://github.com/acme/example/issues/1";
  node("issue-url").value = url;
  const ui = createIssueUI({
    documentRef, translate: (key: string) => key, getSessionId: () => "desktop-default",
    fetcher: async () => {
      node("issue-url").value = url + "0";
      return Response.json({ headSha: "a".repeat(40), previewId: "preview", snapshot: {
        target: { url }, readOnly: true, state: "open", title: "stale", body: "stale",
      } });
    },
  });
  await ui.load();
  assert.equal(node("issue-start").disabled, true);
  assert.equal(node("issue-body").textContent, "");
});

test("validation UI distinguishes check counts from complete tests and warns on incomparable evidence", async () => {
  const { formatBaseline } = await load("task-validation-ui");
  const t = (key: string, values: any) => key + (values?.added === undefined ? "" : "=" + values.added);
  const counts = { added: 2, existing: 1, fixed: 0, unknown: 0 };
  const text = formatBaseline({ baseline: { status: "compared", checks: counts, tests: { ...counts, added: 5 } } }, t);
  assert.match(text, /baseline.checks=2/);
  assert.match(text, /baseline.tests=5/);
  assert.doesNotMatch(formatBaseline({ baseline: { status: "compared", checks: counts } }, t), /baseline.tests/);
  assert.match(formatBaseline({ baseline: { status: "inconclusive", reason: "plan-changed" } }, t), /baseline.plan-changed/);
});
