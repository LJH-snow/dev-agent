import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createDesktopServer } from "../dist/server.js";

const url = "https://github.com/acme/demo/issues/42";
const token = "issue-capability";
const issue = {
  readOnly: true, target: { owner: "acme", repo: "demo", number: 42, url },
  state: "open", title: "Update readme", body: "Write a concise summary.",
  updatedAt: "2026-10-06T00:00:00Z", truncated: false,
};
async function setup(t: TestContext, onFinalRead?: () => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "dev-agent-issue-"));
  const previousDir = process.env.DEV_AGENT_SESSION_DIR;
  process.env.DEV_AGENT_SESSION_DIR = join(home, "sessions");
  t.after(() => {
    if (previousDir === undefined) delete process.env.DEV_AGENT_SESSION_DIR;
    else process.env.DEV_AGENT_SESSION_DIR = previousDir;
  });
  const root = join(home, "repo");
  function git(...args: string[]) {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  }
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  git("config", "user.name", "Local fixture");
  git("config", "user.email", "test@example.invalid");
  git("remote", "add", "origin", "https://github.com/acme/demo.git");
  await writeFile(join(root, "README.md"), "before\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const head = git("rev-parse", "HEAD");
  const state = { current: issue, reads: 0, moveAfter: Infinity, runs: 0, diff: "-before\n+after" };
  const stateFile = join(home, "tasks.json");
  const server = createDesktopServer({
    workspaceRoot: root, worktreeDirectory: join(home, "trees"), workspaceStateFile: stateFile,
    session: { id: "default", async run() {} }, capabilityToken: token,
    githubIssue: async () => {
      state.reads++;
      if (state.reads === 3) await onFinalRead?.();
      return { ok: true, snapshot: state.reads > state.moveAfter ? { ...issue, body: "Edited while creating" } : state.current };
    },
    createSession: (id: string, cwd: string) => {
      const file = join(cwd, "README.md");
      const check = { id: "docs", label: "Docs", command: { executable: "git", args: ["diff", "--check"], cwd, timeoutMs: 5000 } };
      return {
        id, workingDirectory: cwd,
        async run(message, emit, options) {
          assert.equal(options.mode, "plan");
          assert.ok(!message.includes(issue.body));
          assert.ok(options.issue.reference.includes(issue.body));
          assert.deepEqual(options.issue.fileHints, ["README.md"]);
          assert.equal(options.issue.analyze, true);
          emit({ type: "plan-review", data: { review: {
            changeSetId: "edit-42", createdAt: "2026-12-19", additions: 1, deletions: 1,
            files: [{ path: file, kind: "file", diff: state.diff, beforeHash: "a", afterHash: "b",
              additions: 1, deletions: 1, beforeExists: true, afterExists: true }],
          } } });
          emit({ type: "done", data: { status: "done", turns: 1 } });
        },
        async prepareTaskValidation(paths, options) {
          assert.deepEqual(paths, ["README.md"]);
          return { changeSetId: "task:" + id, validationId: options.validationId, status: "ready", checks: [check], summary: "Docs" };
        },
        async runTaskValidation(plan) {
          state.runs++;
          return { ...plan, status: "passed", durationMs: 1, checks: [{ ...check, durationMs: 1, status: "passed" }] };
        },
        async applyPlannedChangeSet(review, _prompt, emit) {
          await writeFile(file, "after\n");
          emit({ type: "validation", data: {
            sessionId: id, changeSetId: review.changeSetId, validationId: "after-42", status: "failed",
            durationMs: 2, summary: "1 check failed", checks: [{ ...check, durationMs: 2, status: "failed", exitCode: 1, output: "PRIVATE_LOG" }],
          } });
          emit({ type: "done", data: { status: "done", turns: 1 } });
        },
      };
    },
  } as any);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  const base = "http://127.0.0.1:" + (server.address() as any).port;
  const post = (path: string, body: object, extra = {}) => fetch(base + "/api/" + path, {
    method: "POST", headers: { "content-type": "application/json", "x-dev-agent-capability": token, ...extra },
    body: JSON.stringify(body),
  });
  const get = (path: string) => fetch(base + "/api/" + path);
  async function preview() {
    const res = await post("github/issue-preview", { url });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const result = await res.json() as any;
    assert.equal(result.snapshot.body, issue.body);
    assert.equal(result.headSha, head);
    assert.ok(result.previewId);
    return { previewId: result.previewId, confirm: true };
  }
  const remove = (path: string) => fetch(base + "/api/" + path, {
    method: "DELETE", headers: { "x-dev-agent-capability": token },
  });
  return { git, root, home, state, post, get, preview, stateFile, remove };
}

test("Issue preview is loopback/capability gated, checks origin and cannot start without explicit consent", async t => {
  const { post, git, state, preview, get } = await setup(t);
  for (const headers of [{ origin: "https://foreign.invalid" }, { "x-dev-agent-capability": "wrong" }]) {
    assert.equal((await post("github/issue-preview", { url }, headers)).status, 403);
  }
  assert.equal((await post("github/issue-preview", { url: url.replace("issues", "pull") })).status, 400);
  assert.equal(state.reads, 0);
  git("remote", "set-url", "origin", "git@github.com:other/demo.git");
  assert.equal((await post("github/issue-preview", { url })).status, 409);
  git("remote", "set-url", "origin", "git@github.com:acme/demo.git");
  const request = await preview();
  assert.equal((await post("github/issue-task", { previewId: request.previewId })).status, 400);
  assert.equal((await post("github/issue-task", { ...request, prompt: "unsafe" })).status, 400);
  assert.deepEqual((await (await get("workspaces")).json() as any).workspaces, []);
});

test("stale issue, moved checkout, and edits mid-creation never activate a task", async t => {
  const { post, preview, state, get, git } = await setup(t);
  const request = await preview();
  state.current = { ...issue, body: "edited" };
  assert.equal((await post("github/issue-task", request)).status, 409);
  state.current = issue;
  const movement = await preview();
  git("commit", "--allow-empty", "-qm", "head moved");
  assert.equal((await post("github/issue-task", movement)).status, 409);
  git("switch", "-q", "-c", "original", "HEAD~");
  const late = await preview();
  state.moveAfter = state.reads + 1;
  assert.equal((await post("github/issue-task", late)).status, 409);
  const tasks = (await (await get("workspaces")).json() as any).workspaces;
  assert.deepEqual(tasks.filter(task => task.state !== "cleaned"), []);
});

test("confirmed Issue → isolated plan → pre-change baseline → reviewed Apply → regression in local PR draft", async t => {
  const { preview, post, get, root, home, state, stateFile } = await setup(t);
  const request = await preview();
  const response = await post("github/issue-task", request);
  assert.equal(response.status, 201);
  const { sessionId, prompt, issuePlanId } = await response.json() as any;
  assert.match(sessionId, /^task-/);
  assert.equal((await post("github/issue-task", request)).status, 409);
  assert.equal((await readFile(stateFile, "utf8")).includes(issue.body), false);
  const baseline = { sessionId, changeSetId: "edit-42", mode: "baseline" };
  assert.equal((await post("task-validation", baseline)).status, 409);
  assert.ok(issuePlanId);
  assert.ok(!prompt.includes(issue.body));
  const chat = { sessionId, message: prompt, mode: "plan", issuePlanId, analyzeIssue: true };
  assert.equal((await post("chat", { ...chat, mode: "normal" })).status, 400);
  assert.equal((await post("chat", { ...chat, sessionId: "default" })).status, 409);
  const plan = await post("chat", chat);
  assert.match(await plan.text(), /event: plan-review/);
  assert.equal((await post("task-validation", { ...baseline, paths: ["other.md"] })).status, 400);
  assert.equal((await post("task-validation", baseline)).status, 202);
  const validation = async () => (await (await get("task-validation?sessionId=" + sessionId)).json() as any);
  for (let i = 0; i < 200 && (await validation()).state === "running"; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await validation()).baseline.status, "captured");
  assert.equal(await readFile(join(home, "trees", sessionId, "README.md"), "utf8"), "before\n");
  const draft = () => get("sessions/" + sessionId + "/pr-draft").then(r => r.text());
  assert.match(await draft(), /not-run/);
  const applied = await post("plans/apply", { sessionId, changeSetId: baseline.changeSetId });
  assert.match(await applied.text(), /event: validation/);
  assert.equal((await post("chat", chat)).status, 409);
  const after = await validation();
  assert.equal(after.baseline.checks.added, 1);
  assert.equal(after.checks[0].baseline, "added");
  assert.equal(state.runs, 1);
  assert.equal(await readFile(join(root, "README.md"), "utf8"), "before\n");
  const markdown = await draft();
  assert.ok(markdown.includes(url));
  assert.match(markdown, /README\.md/);
  assert.match(markdown, /1 new/i);
  assert.doesNotMatch(markdown, /PRIVATE_LOG|Write a concise summary/);
  assert.match(await (await get("sessions/" + sessionId + "/delivery-report")).text(), /1 new/i);
});

test("deleting the Issue session revokes the one-use plan and removes the link without deleting the tree", async t => {
  const { preview, post, remove, get, stateFile, home } = await setup(t);
  const task = await (await post("github/issue-task", await preview())).json() as any;
  const sessionId = task.sessionId;
  assert.equal((await remove("sessions/" + sessionId)).status, 200);
  assert.equal((await post("chat", {
    sessionId, message: task.prompt, mode: "plan", issuePlanId: task.issuePlanId,
  })).status, 409);
  assert.equal((await get("sessions/" + sessionId + "/pr-draft")).status, 409);
  assert.equal((await readFile(stateFile, "utf8")).includes(url), false);
  assert.equal(await readFile(join(home, "trees", sessionId, "README.md"), "utf8"), "before\n");
});

test("a changed task branch cannot consume issue data or leave a phantom running session", async t => {
  const { preview, post, home, get } = await setup(t);
  const task = await (await post("github/issue-task", await preview())).json() as any;
  const sessionId = task.sessionId;
  execFileSync("git", ["switch", "-q", "-c", "other"], { cwd: join(home, "trees", sessionId) });
  const rejected = await post("chat", {
    sessionId, message: task.prompt, mode: "plan", issuePlanId: task.issuePlanId,
  });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json() as any).code, "workspace-branch-mismatch");
  const runs = await (await get("parallel-runs")).json() as any;
  assert.doesNotMatch(JSON.stringify(runs), /"stage":"running"/);
});

test("late GitHub response cannot revive an Issue session deleted while the worktree was being prepared", async t => {
  let resume!: () => void;
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const { post, preview, get, remove, home } = await setup(t, async () => { started(); await paused; });
  const creating = post("github/issue-task", await preview());
  const outcome = await Promise.race([reading.then(() => "reading"), creating.then(() => "responded")]);
  assert.equal(outcome, "reading");
  let sessionId: string;
  try {
    sessionId = (await (await get("workspaces")).json() as any).workspaces[0].sessionId;
    assert.equal((await remove("sessions/" + sessionId)).status, 200);
  } finally { resume(); }
  assert.equal((await creating).status, 409);
  assert.equal(await readFile(join(home, "trees", sessionId, "README.md"), "utf8"), "before\n");
});

test("documentation previews warn about added Node test instructions without a tracked manifest, including on replay", async t => {
  const { get, preview, post, state } = await setup(t);
  state.diff = "--- a/README.md\n+++ b/README.md\n@@\n+Run \`npm test\`.";
  const { sessionId, prompt, issuePlanId } = await (await post("github/issue-task", await preview())).json() as any;
  const plan = await post("chat", { sessionId, message: prompt, mode: "plan", issuePlanId, analyzeIssue: true });
  assert.match(await plan.text(), /"missingTestManifest":true/);
  const replay = await get("sessions/" + sessionId + "/run");
  assert.match(await replay.text(), /"missingTestManifest":true/);
});
