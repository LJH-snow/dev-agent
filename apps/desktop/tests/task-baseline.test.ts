import "../../../scripts/isolated-test-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { ValidationCheckResult, ValidationPlan, ValidationResult } from "@dev-agent/agent-core";
import { DesktopTaskValidationManager } from "../dist/task-validation.js";
import { ChatSession } from "../dist/chat-session.js";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=test", ...args], { cwd });
}

async function fixture(t: TestContext) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "task-baseline-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-q");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "base");
  const manager = new DesktopTaskValidationManager();
  t.after(() => manager.closeAll());
  const paths = ["apps/example/src/foo.ts"];
  function check(id: string, status: ValidationCheckResult["status"], output?: string): ValidationCheckResult {
    return {
      id, label: id, status, durationMs: 2, output,
      command: { executable: "pnpm", args: ["test", id], cwd, timeoutMs: 5000 },
      exitCode: status === "passed" ? 0 : 1,
    };
  }
  function result(checks: ValidationCheckResult[]): ValidationResult {
    return {
      validationId: "after", changeSetId: "separate-apply-id", durationMs: 10, summary: "run",
      status: checks.some((entry) => entry.status === "failed") ? "failed" : "passed",
      checks,
    };
  }
  async function run(checks: ValidationCheckResult[], mode: "baseline" | "all" | "failed" = "baseline",
    mutate?: () => Promise<void>, planned = paths) {
    await manager.start("session", {
      prepareTaskValidation(_, { validationId } = {}) {
        return {
          validationId: validationId!, changeSetId: "task:session", status: "ready", summary: "plan",
          checks: checks.map(({ id, label, command }) => ({ id, label, command })),
        };
      },
      async runTaskValidation(plan: ValidationPlan) {
        await mutate?.();
        return {
          ...result(checks), validationId: plan.validationId, changeSetId: plan.changeSetId,
          checks: checks.filter((c) => plan.checks.some((p) => p.id === c.id)),
        };
      },
    }, mode === "baseline" ? 0 : planned.length, planned, "default", mode, cwd);
    for (let i = 0; i < 500 && manager.hasRunning("session"); i++) await delay(10);
    assert.equal(manager.hasRunning("session"), false);
    return manager.get("session");
  }
  return { cwd, manager, check, paths, run, result };
}

function report(reporter: "tap" | "spec", failures: number[]): string {
  const source = `
    import test from "node:test";
    for (let i = 0; i < 4; i++) test("case-super-private-" + i, () => {
      if (${JSON.stringify(failures)}.includes(i)) throw new Error("secret-failure-output");
    });
  `;
  const execution = spawnSync(process.execPath, ["--test-reporter=" + reporter, "--input-type=module", "-e", source], {
    encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, FORCE_COLOR: undefined, NO_COLOR: "1" },
  });
  assert.equal(execution.status, failures.length > 0 ? 1 : 0, execution.stderr);
  return execution.stdout;
}

test("checks distinguish regressions from fixed and pre-existing failures and prioritize regressions", async (t) => {
  const { check, run } = await fixture(t);
  const before = await run([check("old", "failed"), check("resolved", "failed"), check("regression", "passed")]);
  assert.equal(before.mode, "baseline");
  assert.equal(before.baseline?.status, "captured");
  const after = await run([check("old", "failed"), check("resolved", "passed"), check("regression", "failed")], "all");
  assert.equal(after.state, "failed");
  assert.equal(after.baseline?.status, "compared");
  assert.deepEqual(after.baseline?.checks, { added: 1, fixed: 1, existing: 1, unknown: 0 });
  assert.deepEqual(after.checks.map((c) => c.baseline), ["existing", "fixed", "added"]);
  assert.equal(after.baseline?.tests, undefined);
  assert.ok(after.failureSummary!.indexOf("regression") < after.failureSummary!.indexOf("old"));
  const partial = await run([check("old", "passed"), check("resolved", "passed"), check("regression", "passed")], "failed");
  assert.equal(partial.baseline?.reason, "partial-run");
});

for (const reporter of ["tap", "spec"] as const) {
  test(`real Node ${reporter} reports expose test regressions even when failure totals are equal`, async (t) => {
    const { check, run, result, cwd, manager, paths } = await fixture(t);
    const before = await run([check("test", "failed", report(reporter, [0, 1]))]);
    const after = await manager.compareApplied("session", result([check("test", "failed", report(reporter, [1, 2]))]),
      "default", cwd, paths);
    assert.equal(after?.baseline?.status, "compared");
    assert.deepEqual(after.baseline.tests, { added: 1, fixed: 1, existing: 1, unknown: 0 });
    assert.deepEqual(after.baseline.testTotals, { before: { passed: 2, failed: 2 }, after: { passed: 2, failed: 2 } });
    assert.equal(after.checks[0].newTestFailures, 1);
    assert.equal(after.baseline.capturedAt, before.baseline!.capturedAt);
    assert.equal(after.validationId, "after");
    assert.equal(after.changedFiles, 1);
    assert.deepEqual(manager.get("session"), after);
    assert.doesNotMatch(JSON.stringify([before, after]), /case-super-private|secret-failure-output|pnpm|task-baseline-/);
  });
}

test("missing, duplicated, truncated and oversized test evidence never implies repaired cases", async (t) => {
  const { check, run, result, cwd, manager, paths } = await fixture(t);
  const output = report("tap", []);
  await run([check("test", "failed", report("tap", [0]))]);
  for (const invalid of [undefined, output.split("1..4")[0], output + output, " ".repeat(65536) + output,
    output.replaceAll("case-super-private-0", "case-super-private-1")]) {
    const after = await manager.compareApplied("session", result([check("test", "passed", invalid)]), "default", cwd, paths);
    assert.equal(after?.baseline?.checks?.fixed, 1);
    assert.equal(after?.baseline?.tests, undefined);
  }
  const removed = await manager.compareApplied("session",
    result([check("test", "passed", output.replaceAll("case-super-private-0", "renamed"))]), "default", cwd, paths);
  assert.equal(removed?.baseline?.tests?.fixed, 0);
  assert.equal(removed?.baseline?.tests?.unknown, 1);
});

test("capture refuses dirty worktrees, unsafe planning paths and checks outside the task", async (t) => {
  const { run, check, cwd } = await fixture(t);
  const good = check("test", "passed");
  for (const path of ["../outside.ts", "/absolute/file.ts", "", "a/../b", "a\0b", ":(glob)*.ts"]) {
    await assert.rejects(run([good], "baseline", undefined, [path]), { code: "task-baseline-invalid-paths" });
  }
  await assert.rejects(run([{ ...good, command: { ...good.command, cwd: tmpdir() } }]), { code: "task-baseline-invalid-plan" });
  await writeFile(join(cwd, "untracked"), "dirty");
  await assert.rejects(run([good]), { code: "task-baseline-dirty" });
});

test("a baseline that dirties the worktree cannot authorize any later comparison", async (t) => {
  const { run, check, cwd } = await fixture(t);
  const before = await run([check("test", "failed")], "baseline", () => writeFile(join(cwd, "untracked"), "dirty"));
  assert.equal(before.baseline?.status, "inconclusive");
  assert.equal(before.baseline?.reason, "workspace-changed");
  const after = await run([check("test", "passed")], "all");
  assert.equal(after.baseline, undefined);
});

test("changes in policy, command, paths, or git HEAD prevent comparisons and clearing isolates sessions", async (t) => {
  const { run, check, result, manager, cwd, paths } = await fixture(t);
  await run([check("test", "failed")]);
  const good = check("test", "passed");
  assert.equal((await manager.compareApplied("other", result([good]), "default", cwd, paths))?.baseline, undefined);
  assert.equal(manager.get("other").state, "passed");
  for (const [entry, policy, changed] of [
    [good, "strict", paths],
    [{ ...good, command: { ...good.command, args: ["different"] } }, "default", paths],
    [good, "default", ["apps/example/src/bar.ts"]],
  ] as const) {
    const after = await manager.compareApplied("session", result([entry]), policy, cwd, changed);
    assert.equal(after?.baseline?.reason, "plan-changed");
    assert.equal(after?.baseline?.checks, undefined);
  }
  git(cwd, "commit", "-q", "--allow-empty", "-m", "new");
  const moved = await run([good], "all");
  assert.equal(moved.baseline?.reason, "workspace-changed");
  assert.equal(moved.baseline?.status, "inconclusive");
  manager.clear("session");
  assert.equal((await manager.compareApplied("session", result([good]), "default", cwd, paths))?.baseline, undefined);
});

test("unexecuted and timed-out checks cannot count as a fix or a regression", async (t) => {
  const { run, check } = await fixture(t);
  await run([check("test", "failed"), check("later", "skipped"), check("lint", "passed")]);
  const after = await run([
    check("test", "blocked"), check("later", "failed"), { ...check("lint", "failed"), reason: "check timed out after 10ms" },
  ], "all");
  assert.equal(after.baseline?.status, "inconclusive");
  assert.deepEqual(after.baseline?.checks, { added: 0, fixed: 0, existing: 0, unknown: 3 });
});

test("missing pnpm dependencies do not become fixes or regressions in injected validation results", async (t) => {
  const { run, check } = await fixture(t);
  const missing = check("one:test", "failed", "ERR_PNPM_NO_OFFLINE_TARBALL Missing from /private/fixture");
  const ok = check("one:test", "passed");
  const other = check("typecheck", "passed");
  assert.equal((await run([missing])).baseline?.status, "inconclusive");
  await run([missing, other]);
  const after = await run([ok, other], "all");
  assert.deepEqual(after.baseline?.checks, { added: 0, fixed: 0, existing: 0, unknown: 1 });
  await run([ok, other]);
  const reverse = await run([missing, other], "all");
  assert.deepEqual(reverse.baseline?.checks, { added: 0, fixed: 0, existing: 0, unknown: 1 });
  assert.doesNotMatch(JSON.stringify(reverse), /private\/fixture|ERR_PNPM/);
});

test("an empty pnpm filter is not a passing baseline but a real child failure still counts", async (t) => {
  const { run, check } = await fixture(t);
  const test = check("example:test", "passed");
  const cmd = { ...test.command, args: ["--filter", "@dev-agent/example", "test"] };
  const noMatch = await run([{ ...test, command: cmd, output: "Scope: 0 of 2 workspace projects" }]);
  assert.equal(noMatch.baseline?.status, "inconclusive");
  await run([{ ...test, command: cmd }]);
  const result = await run([{ ...test, command: cmd, status: "failed", exitCode: 1,
    output: "ERR_PNPM_NO_OFFLINE_TARBALL\n$ node --test\n[ELIFECYCLE] Command failed with exit code 1." }], "all");
  assert.equal(result.baseline?.checks?.added, 1);
});

test("cancelling a second capture discards both its result and the previous baseline", async (t) => {
  const { run, check, manager } = await fixture(t);
  await run([check("test", "passed")]);
  const cancelled = await run([check("test", "failed")], "baseline", async () => { manager.cancel("session"); });
  assert.equal(cancelled.baseline?.reason, "cancelled");
  assert.equal(cancelled.state, "blocked");
  assert.equal((await run([check("test", "passed")], "all")).baseline, undefined);
});

test("a real desktop validation plan compares pnpm package test output before and after editing", async (t) => {
  const { cwd, manager } = await fixture(t);
  const pkg = join(cwd, "apps/example");
  const paths = ["apps/example/example.test.mjs"];
  await mkdir(pkg, { recursive: true });
  await writeFile(join(cwd, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\nverifyDepsBeforeRun: false\noffline: true\n");
  await writeFile(join(cwd, "package.json"), JSON.stringify({ private: true }));
  await writeFile(join(cwd, ".gitignore"), "node_modules/\npnpm-lock.yaml\n");
  await writeFile(join(pkg, "package.json"), JSON.stringify({
    name: "@dev-agent/example", scripts: { test: "node --test --test-reporter=tap example.test.mjs" },
  }));
  const source = 'import test from "node:test"; test("known", () => { throw new Error("private"); });';
  await writeFile(join(cwd, paths[0]), source);
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", "example");
  const previous = process.env;
  process.env = { ...previous, DEV_AGENT_MODEL_PROVIDER: "ollama", NO_COLOR: "1" };
  delete process.env.NODE_TEST_CONTEXT;
  delete process.env.FORCE_COLOR;
  t.after(() => { process.env = previous; });
  const session = new ChatSession({
    sessionId: "example", workingDirectory: cwd, validationPolicy: "default", mcpServers: [], rustBinaryPath: "",
  });
  t.after(() => session.close());
  await manager.start("example", session, 0, paths, "default", "baseline", cwd);
  for (let i = 0; i < 500 && manager.hasRunning("example"); i++) await delay(20);
  const baseline = manager.get("example");
  assert.equal(baseline.state, "failed");
  assert.equal(baseline.baseline?.status, "captured");
  await writeFile(join(cwd, paths[0]), source.replace('throw new Error("private");', ""));
  await manager.start("example", session, 1, paths, "default", "all", cwd);
  for (let i = 0; i < 500 && manager.hasRunning("example"); i++) await delay(20);
  const after = manager.get("example");
  assert.equal(after.state, "passed");
  assert.deepEqual(after.baseline?.tests, { fixed: 1, added: 0, existing: 0, unknown: 0 });
  assert.deepEqual(after.baseline?.testTotals, { before: { passed: 0, failed: 1 }, after: { passed: 1, failed: 0 } });
});

test("clearing a task discards an in-flight capture even if its runner completes afterwards", async (t) => {
  const { run, check, manager } = await fixture(t);
  await run([check("test", "failed")], "baseline", async () => manager.clear("session"));
  assert.equal(manager.get("session").state, "idle");
  assert.equal((await run([check("test", "passed")], "all")).baseline, undefined);
  manager.closeAll();
  assert.equal(manager.get("session").state, "idle");
});

test("partial case coverage flags incomplete evidence, even when another package has full results", async (t) => {
  const { run, check } = await fixture(t);
  const complete = report("spec", []);
  await run([check("one:test", "passed", complete), check("two:test", "passed", complete)]);
  const after = await run([check("one:test", "passed", complete), check("two:test", "failed", "truncated")], "all");
  assert.equal(after.baseline?.status, "inconclusive");
  assert.equal(after.baseline?.reason, "incomplete");
  assert.equal(after.baseline?.checks?.added, 1);
  assert.deepEqual(after.baseline?.testTotals, { before: { passed: 4, failed: 0 }, after: { passed: 4, failed: 0 } });
});
