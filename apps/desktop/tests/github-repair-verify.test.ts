import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDesktopServer } from "../dist/server.js";
import { normalizeCiDiagnosisSnapshot } from "../dist/github-ci-diagnosis.js";

const compareModulePath = "../dist/github-repair-verify.js";
const url = "https://github.com/acme/demo/pull/42";
const newSha = "b".repeat(40);

function diagnosis(shaValue: string, checks: { name: string; state: string; workflow?: string }[], overrides: any = {}) {
  return { readOnly: true, target: { owner: "acme", repo: "demo", number: 42, url }, headSha: shaValue,
    stale: false, evidence: "checks-only", checks: checks.map((check) => ({ workflow: "CI", url: "", ...check })),
    runs: [], truncated: false, ...overrides };
}

test("repair verification compares check states and classifies the outcome", async () => {
  const { compareCiDiagnosis } = await import(compareModulePath);
  const sha = "a".repeat(40);
  const before = diagnosis(sha, [{ name: "build", state: "failed" }, { name: "lint", state: "passed" }]);
  const repaired = diagnosis(newSha, [{ name: "build", state: "passed" }, { name: "lint", state: "passed" }]);
  const result = compareCiDiagnosis(before as any, repaired as any);
  assert.equal(result.verdict, "repaired");
  assert.equal(result.stale, false);
  assert.deepEqual(result.before, { failed: 1, total: 2 });
  assert.deepEqual(result.after, { failed: 0, total: 2 });
  assert.equal(result.rows.find((row) => row.name === "build")?.after, "passed");

  const improved = diagnosis(newSha, [{ name: "build", state: "passed" }, { name: "lint", state: "passed" }, { name: "test", state: "failed" }]);
  assert.equal(compareCiDiagnosis(before as any, improved as any).verdict, "unresolved");

  const partlyFailing = diagnosis(sha, [{ name: "build", state: "failed" }, { name: "lint", state: "failed" }]);
  const oneFixed = diagnosis(newSha, [{ name: "build", state: "passed" }, { name: "lint", state: "failed" }]);
  assert.equal(compareCiDiagnosis(partlyFailing as any, oneFixed as any).verdict, "improved");

  const stillFailing = diagnosis(newSha, [{ name: "build", state: "failed" }, { name: "lint", state: "passed" }]);
  assert.equal(compareCiDiagnosis(before as any, stillFailing as any).verdict, "unresolved");

  const staleAfter = diagnosis(newSha, [{ name: "build", state: "passed" }], { stale: true, evidence: "stale", checks: [] });
  assert.equal(compareCiDiagnosis(before as any, staleAfter as any).verdict, "inconclusive");

  const noFailures = diagnosis(sha, [{ name: "build", state: "passed" }]);
  assert.equal(compareCiDiagnosis(noFailures as any, repaired as any).verdict, "inconclusive");

  const vanished = diagnosis(newSha, []);
  const vanishedResult = compareCiDiagnosis(before as any, vanished as any);
  assert.equal(vanishedResult.verdict, "inconclusive");
  assert.equal(vanishedResult.rows.find((row) => row.name === "build")?.after, "unknown");
});

test("repair lineage is captured on repair creation and verification closes the loop", async () => {
  const { root, container, sha } = await repo();
  let mode: "failing" | "repaired" | "disabled" = "failing";
  const server = createDesktopServer({
    session: { id: "desktop-default", async run() {} }, workspaceRoot: root,
    worktreeDirectory: join(container, "worktrees"), workspaceStateFile: join(container, "state.json"),
    createSession: (sessionId: string, workingDirectory?: string) => ({ id: sessionId, workingDirectory, async run() {} }),
    capabilityToken: "verify-test-token",
    githubCiDiagnosis: async () => {
      if (mode === "disabled") return { ok: false, code: "opt-in-required" };
      if (mode === "repaired") return { ok: true, snapshot: diagnosis(newSha, [{ name: "build", state: "passed" }]) };
      return { ok: true, snapshot: diagnosis(sha, [{ name: "build", state: "failed" }]) };
    },
  } as any);
  const base = await start(server);
  try {
    const noLineage = await fetch(`${base}/api/github/repair-lineage?sessionId=task-none-1`);
    assert.equal(noLineage.status, 404);
    const verifyNothing = await post(base, "/api/github/repair-verify", { sessionId: "task-none-1" });
    assert.equal(verifyNothing.status, 404);

    const repair = await post(base, "/api/github/ci-repair", { url, expectedSha: sha, confirm: true });
    assert.equal(repair.status, 201);
    const task = await repair.json() as any;

    const beforeReport = await (await fetch(`${base}/api/sessions/${task.sessionId}/delivery-report`)).text();
    assert.doesNotMatch(beforeReport, /Remote CI verification/);

    const lineage = await (await fetch(`${base}/api/github/repair-lineage?sessionId=${task.sessionId}`)).json() as any;
    assert.equal(lineage.prUrl, url);
    assert.equal(lineage.failedSha, sha);
    assert.equal(lineage.branch, task.branch);
    assert.equal(lineage.lastVerification, undefined);

    mode = "repaired";
    const verified = await post(base, "/api/github/repair-verify", { sessionId: task.sessionId });
    assert.equal(verified.status, 200);
    const payload = await verified.json() as any;
    assert.equal(payload.prUrl, url);
    assert.equal(payload.failedSha, sha);
    assert.equal(payload.verification.verdict, "repaired");
    assert.equal(payload.verification.afterHeadSha, newSha);
    assert.match(payload.verifiedAt, /^\d{4}-\d{2}-\d{2}T/);

    const lineageAfter = await (await fetch(`${base}/api/github/repair-lineage?sessionId=${task.sessionId}`)).json() as any;
    assert.equal(lineageAfter.lastVerification.verdict, "repaired");

    const afterReport = await (await fetch(`${base}/api/sessions/${task.sessionId}/delivery-report`)).text();
    assert.match(afterReport, /Remote CI verification/);
    assert.match(afterReport, /Verdict: repaired/);
    assert.match(afterReport, /snapshot from its recorded time/);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); await rm(container, { recursive: true, force: true }); }
});

test("repair verification refuses unknown sessions, disabled integration, and untrusted origins", async () => {
  const { root, container, sha } = await repo();
  let mode: "failing" | "disabled" = "failing";
  const server = createDesktopServer({
    session: { id: "desktop-default", async run() {} }, workspaceRoot: root,
    worktreeDirectory: join(container, "worktrees"), workspaceStateFile: join(container, "state.json"),
    createSession: (sessionId: string, workingDirectory?: string) => ({ id: sessionId, workingDirectory, async run() {} }),
    capabilityToken: "verify-test-token",
    githubCiDiagnosis: async () => mode === "disabled" ? { ok: false, code: "opt-in-required" }
      : { ok: true, snapshot: diagnosis(sha, [{ name: "build", state: "failed" }]) },
  } as any);
  const base = await start(server);
  try {
    const repair = await post(base, "/api/github/ci-repair", { url, expectedSha: sha, confirm: true });
    assert.equal(repair.status, 201);
    const task = await repair.json() as any;

    const origin = await fetch(`${base}/api/github/repair-lineage?sessionId=${task.sessionId}`, {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(origin.status, 403);

    mode = "disabled";
    const verifyDisabled = await post(base, "/api/github/repair-verify", { sessionId: task.sessionId });
    assert.equal(verifyDisabled.status, 403);
    assert.equal((await verifyDisabled.json() as any).code, "opt-in-required");

    const badBody = await post(base, "/api/github/repair-verify", { sessionId: task.sessionId, force: true });
    assert.equal(badBody.status, 400);

    const wrongToken = await fetch(base + "/api/github/repair-verify", {
      method: "POST", headers: { "content-type": "application/json", "x-dev-agent-capability": "wrong" }, body: JSON.stringify({ sessionId: task.sessionId }),
    });
    assert.equal(wrongToken.status, 403);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); await rm(container, { recursive: true, force: true }); }
});

async function repairFixture(t: TestContext, beforeVerify?: () => Promise<void>, scenario?: "overflow" | "renamed") {
  const { root, container, sha } = await repo();
  const workspaceStateFile = join(container, "state.json");
  const worktreeDirectory = join(container, "worktrees");
  const sessionDir = join(container, "sessions");
  await mkdir(sessionDir);
  const previous = {
    DEV_AGENT_SESSION_DIR: process.env.DEV_AGENT_SESSION_DIR,
    DEV_AGENT_MEMORY_FILE: process.env.DEV_AGENT_MEMORY_FILE,
  };
  process.env.DEV_AGENT_SESSION_DIR = sessionDir;
  delete process.env.DEV_AGENT_MEMORY_FILE;
  let server: ReturnType<typeof createDesktopServer>;
  let base: string;
  const close = async () => {
    if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(async () => {
    await close();
    for (const key of ["DEV_AGENT_SESSION_DIR", "DEV_AGENT_MEMORY_FILE"] as const) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(container, { recursive: true, force: true });
  });
  const restart = async () => {
    await close();
    server = createDesktopServer({
      session: { id: "desktop-default", async run() {} }, workspaceRoot: root, workspaceStateFile, worktreeDirectory,
      createSession: (id, workingDirectory) => ({ id, workingDirectory, async run() {} }),
      capabilityToken: "verify-test-token",
      githubCiDiagnosis: async (_, expectedSha) => {
        if (!expectedSha) await beforeVerify?.();
        if (scenario === "renamed") {
          const check = expectedSha
            ? { workflow: "CI", name: "linux/test", state: "failed" }
            : { workflow: "CI/linux", name: "test", state: "passed" };
          return { ok: true, snapshot: diagnosis(expectedSha ?? newSha, [check]) };
        }
        return { ok: true, snapshot: diagnosis(expectedSha ?? newSha,
          [{ name: "build", state: expectedSha ? "failed" : "passed" },
            { name: "lint", state: "passed", workflow: "CI github_pat_dummy_value_should_be_masked" },
            ...(!expectedSha && scenario === "overflow"
              ? Array.from({ length: 63 }, (_, i) => ({ name: "case-" + i, state: i < 62 ? "passed" : "failed" }))
              : [])],
          { runs: [{ id: 1, name: "private-run-name", url: "", failedLog: "private-log-material", logTruncated: false }] }) };
      },
    });
    base = await start(server);
  };
  await restart();
  const repair = await post(base, "/api/github/ci-repair", { url, expectedSha: sha, confirm: true });
  assert.equal(repair.status, 201);
  const { sessionId, branch } = await repair.json() as { sessionId: string; branch: string };
  return {
    get base() { return base; }, sha, sessionId, branch, workspaceStateFile, sessionDir, restart,
    worktree: join(worktreeDirectory, sessionId),
    lineage: (id = sessionId) => fetch(`${base}/api/github/repair-lineage?sessionId=${id}`),
    verify: () => post(base, "/api/github/repair-verify", { sessionId }),
    report: () => fetch(`${base}/api/sessions/${sessionId}/delivery-report`).then((response) => response.text()),
    state: () => readFile(workspaceStateFile, "utf8"),
  };
}

test("a repair baseline survives restart and the next restart restores the verified delivery report without logs", async (t) => {
  const task = await repairFixture(t);
  await task.restart();
  const restored = await task.lineage();
  assert.equal(restored.status, 200);
  const lineage = await restored.json() as any;
  assert.equal(lineage.prUrl, url);
  assert.equal(lineage.branch, task.branch);
  assert.equal(lineage.failedSha, task.sha);
  assert.equal(lineage.lastVerification, undefined);
  assert.doesNotMatch(await task.report(), /Remote CI verification/);
  assert.doesNotMatch(await task.state(), /private-run-name|private-log-material|failedLog|dummy_value_should_be_masked/);
  const result = await task.verify();
  assert.equal(result.status, 200);
  const { verification, verifiedAt } = await result.json() as any;
  assert.equal(verification.verdict, "repaired");
  assert.deepEqual(verification.before, { failed: 1, total: 2 });
  assert.equal(verification.rows[0].before, "failed");
  assert.equal(verification.rows[0].after, "passed");
  assert.doesNotMatch(JSON.stringify(verification), /dummy_value_should_be_masked/);
  await task.restart();
  const checked = await (await task.lineage()).json() as any;
  assert.deepEqual(checked.lastVerification, verification);
  assert.equal(checked.lastVerifiedAt, verifiedAt);
  const report = await task.report();
  assert.match(report, /Verdict: repaired/);
  assert.ok(report.includes(`Before head: ${task.sha}; after head: ${newSha}; verified at: ${verifiedAt}`));
  assert.doesNotMatch(await task.state(), /private-run-name|private-log-material|failedLog|dummy_value_should_be_masked/);
});

test("repair evidence cannot be read or refreshed for a worktree on the wrong branch", async (t) => {
  const task = await repairFixture(t);
  git(task.worktree, "switch", "-qc", "unrelated");
  assert.equal((await task.lineage()).status, 404);
  assert.equal((await task.verify()).status, 404);
  git(task.worktree, "switch", "-q", task.branch);
  assert.equal((await task.lineage()).status, 200);
});

test("the same path and branch in an unrelated Git repository cannot take over a repair", async (t) => {
  const task = await repairFixture(t);
  await rename(task.worktree, task.worktree + "-moved");
  await mkdir(task.worktree);
  git(task.worktree, "init", "-q", "-b", task.branch);
  git(task.worktree, "commit", "--allow-empty", "-qm", "unrelated");
  await task.restart();
  assert.equal((await task.lineage()).status, 404);
  assert.equal((await task.verify()).status, 404);
});

test("lineage and verification require the exact task id, without session aliases", async (t) => {
  const task = await repairFixture(t);
  const alias = task.sessionId.replace("-", "/");
  assert.equal((await task.lineage(alias)).status, 400);
  assert.equal((await post(task.base, "/api/github/repair-verify", { sessionId: alias })).status, 400);
  assert.equal((await fetch(`${task.base}/api/github/repair-lineage`)).status, 400);
});

test("a pending verification cannot resurrect a deleted repair", async (t) => {
  let task: Awaited<ReturnType<typeof repairFixture>>;
  task = await repairFixture(t, async () => {
    const deleted = await fetch(`${task.base}/api/sessions/${task.sessionId}`, {
      method: "DELETE", headers: { "x-dev-agent-capability": "verify-test-token" },
    });
    assert.equal(deleted.status, 200);
  });
  assert.equal((await task.verify()).status, 409);
  assert.equal((await task.lineage()).status, 404);
  await task.restart();
  assert.equal((await task.lineage()).status, 404);
});

test("restoring repair metadata rejects stale SHAs and evidence copied between two tasks at the same commit", async (t) => {
  const task = await repairFixture(t);
  const other = await (await post(task.base, "/api/workspaces", {})).json() as any;
  const state = JSON.parse(await task.state());
  const original = state.workspaces.find((record) => record.sessionId === task.sessionId);
  const unrelated = state.workspaces.find((record) => record.sessionId === other.sessionId);
  assert.ok(original.repairLineage);
  unrelated.repairLineage = original.repairLineage;
  original.baseCommit = newSha;
  await writeFile(task.workspaceStateFile, JSON.stringify(state));
  await task.restart();
  assert.equal((await task.lineage()).status, 404);
  assert.equal((await task.lineage(other.sessionId)).status, 404);
  const listing = await (await fetch(`${task.base}/api/workspaces`)).json() as any;
  assert.equal(listing.workspaces.length, 2);
});

test("a failed durable write never claims a new successful verification", async (t) => {
  const task = await repairFixture(t);
  await rm(task.workspaceStateFile);
  await mkdir(task.workspaceStateFile);
  const result = await task.verify();
  assert.equal(result.status, 500);
  assert.equal((await result.json() as any).code, "workspace-state-failed");
  assert.doesNotMatch(await task.report(), /Remote CI verification/);
});

for (const resource of ["workspaces", "sessions"]) {
  test(`deleting the repair task via ${resource} clears its evidence immediately and across restarts`, async (t) => {
    const task = await repairFixture(t);
    const response = await fetch(`${task.base}/api/${resource}/${task.sessionId}`, {
      method: "DELETE", headers: { "x-dev-agent-capability": "verify-test-token" },
    });
    assert.equal(response.status, 200);
    assert.equal((await task.lineage()).status, 404);
    assert.equal((await task.verify()).status, 404);
    assert.ok(!(await task.state()).includes(url));
    await task.restart();
    assert.equal((await task.lineage()).status, 404);
  });
}

test("renaming an ordinary session cannot attach it to an existing repair task", async (t) => {
  const task = await repairFixture(t);
  await writeFile(join(task.sessionDir, "ordinary.json"), "{}");
  const result = await post(task.base, "/api/sessions/ordinary/rename", { sessionId: task.sessionId });
  assert.equal(result.status, 409);
  assert.equal((await task.lineage()).status, 200);
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env,
    GIT_AUTHOR_NAME: "Repair verify tests", GIT_AUTHOR_EMAIL: "verify@example.invalid",
    GIT_COMMITTER_NAME: "Repair verify tests", GIT_COMMITTER_EMAIL: "verify@example.invalid" } }).trim();
}
async function repo() {
  const container = await mkdtemp(join(tmpdir(), "desktop-repair-verify-")); const root = join(container, "repo"); await mkdir(root);
  git(root, "init", "-q"); git(root, "config", "user.name", "Repair verify tests"); git(root, "config", "user.email", "verify@example.invalid");
  await writeFile(join(root, "README.md"), "base\n"); git(root, "add", "."); git(root, "commit", "-qm", "base");
  return { container, root, sha: git(root, "rev-parse", "HEAD") };
}
async function start(server: any): Promise<string> {
  return new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => {
    const addr = server.address(); assert.ok(addr && typeof addr !== "string"); resolve(`http://127.0.0.1:${addr.port}`);
  }); });
}
function post(base: string, path: string, body: any, token = "verify-test-token") {
  return fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-dev-agent-capability": token }, body: JSON.stringify(body) });
}

test("duplicate check identities cannot hide a failing result behind a later pass", async () => {
  const { compareCiDiagnosis } = await import(compareModulePath);
  const before = diagnosis("a".repeat(40), [{ name: "build", state: "failed" }]);
  const after = diagnosis(newSha, [{ name: "Build", state: "failed" }, { name: "build", state: "passed" }]);
  assert.equal(compareCiDiagnosis(before, after).verdict, "inconclusive");
});

test("an incomplete check list remains inconclusive across a restart", async t => {
  const task = await repairFixture(t, undefined, "overflow");
  const response = await task.verify();
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).verification.verdict, "inconclusive");
  await task.restart();
  assert.match(await task.report(), /Verdict: inconclusive/);
});

test("a slash in another workflow cannot repair a missing check, including after restart", async (t) => {
  const task = await repairFixture(t, undefined, "renamed");
  await task.restart();
  const response = await task.verify();
  assert.equal(response.status, 200);
  const { verification } = await response.json() as any;
  assert.equal(verification.verdict, "inconclusive");
  assert.deepEqual(verification.rows.map(({ workflow, name, before, after }) => [workflow, name, before, after]), [
    ["CI/linux", "test", "unknown", "passed"],
    ["CI", "linux/test", "failed", "unknown"],
  ]);
  assert.notEqual(verification.rows[0].key, verification.rows[1].key);
  await task.restart();
  assert.deepEqual((await (await task.lineage()).json() as any).lastVerification, verification);
  assert.match(await task.report(), /Verdict: inconclusive/);
});

test("literal percent escapes and separators identify different checks while simple keys remain compatible", async () => {
  const { compareCiDiagnosis } = await import(compareModulePath);
  const checks = [
    { workflow: "CI", name: "build" },
    { workflow: "CI", name: "linux/test" },
    { workflow: "CI/linux", name: "test" },
    { workflow: "CI%2flinux", name: "test" },
    { workflow: "CI", name: "linux%2Ftest" },
  ];
  const before = diagnosis("a".repeat(40), checks.map((check) => ({ ...check, state: "failed" })));
  const after = diagnosis(newSha, checks.map((check) => ({ ...check, state: "passed" })));
  const result = compareCiDiagnosis(before, after);
  assert.equal(result.verdict, "repaired");
  assert.equal(result.rows[0].key, "ci/build");
  assert.equal(new Set(result.rows.map((row) => row.key)).size, checks.length);
});

test("long check keys survive normalization without losing distinct suffixes", async () => {
  const { compareCiDiagnosis, normalizeRepairVerification } = await import(compareModulePath);
  const workflow = "x".repeat(160);
  const name = "/".repeat(159);
  const before = diagnosis("a".repeat(40), [{ workflow, name: name + "a", state: "failed" }]);
  const after = diagnosis(newSha, [{ workflow, name: name + "b", state: "passed" }]);
  const result = compareCiDiagnosis(before, after);
  assert.equal(result.verdict, "inconclusive");
  assert.notEqual(result.rows[0].key, result.rows[1].key);
  assert.ok(result.rows.every((row) => row.key.length <= 200));
  assert.deepEqual(normalizeRepairVerification(result), result);
  const fixed = diagnosis(newSha, [{ workflow, name: name + "a", state: "passed" }]);
  assert.equal(compareCiDiagnosis(before, fixed).verdict, "repaired");
});

test("lossy or missing check names cannot prove a repair, but named checks with no workflow still can", async () => {
  const { compareCiDiagnosis } = await import(compareModulePath);
  const prefix = "x".repeat(160);
  for (const [failed, passed, expected] of [
    [{ name: prefix + "A" }, { name: prefix + "B" }, "inconclusive"],
    [{ workflow: prefix + "A", name: "build" }, { workflow: prefix + "B", name: "build" }, "inconclusive"],
    [{ name: "" }, { name: " " }, "inconclusive"],
    [{ workflow: "", name: prefix }, { workflow: "", name: prefix }, "repaired"],
  ] as const) {
    const rawBefore = diagnosis("a".repeat(40), [{ ...failed, state: "failed" }]);
    const rawAfter = diagnosis(newSha, [{ ...passed, state: "passed" }]);
    assert.equal(compareCiDiagnosis(rawBefore, rawAfter).verdict, expected);
    const before = normalizeCiDiagnosisSnapshot(rawBefore);
    const after = normalizeCiDiagnosisSnapshot(rawAfter);
    assert.ok(before && after);
    assert.equal(compareCiDiagnosis(before, after).verdict, expected);
  }
});
