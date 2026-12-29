import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { LocalExecutor } from "@dev-agent/executor";
import type { Executor, ExecutorResult, ExecutorRunOptions } from "@dev-agent/executor";
import {
  createValidationRunner,
  type ValidationRunnerOptions,
} from "../dist/index.js";
import type { ValidationPlan } from "@dev-agent/agent-core";

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options?: ExecutorRunOptions;
}

function plan(checks: ValidationPlan["checks"], status: ValidationPlan["status"] = "ready"): ValidationPlan {
  return {
    validationId: "validation:runner",
    changeSetId: "cs-runner",
    status,
    checks,
    summary: `${checks.length} planned`,
  };
}

function check(id: string): ValidationPlan["checks"][number] {
  return {
    id,
    label: id,
    command: {
      executable: "trusted-check",
      args: ["--check", id],
      cwd: "/workspace",
      timeoutMs: 500,
    },
  };
}

function fakeExecutor(
  handler: (command: string, args: readonly string[], options?: ExecutorRunOptions) => Promise<ExecutorResult>
): { executor: Executor; calls: Call[] } {
  const calls: Call[] = [];
  const executor: Executor = {
    async run(command, args = [], options) {
      calls.push({ command, args: [...args], options });
      return handler(command, args, options);
    },
  };
  return { executor, calls };
}

function ok(stdout = "ok"): ExecutorResult {
  return { stdout, stderr: "", exitCode: 0, durationMs: 7 };
}

function failed(stderr = "failed"): ExecutorResult {
  return { stdout: "", stderr, exitCode: 1, durationMs: 9 };
}

const packageTest = {
  ...check("package:@dev-agent/example:test"),
  command: {
    executable: "pnpm", args: ["--filter", "@dev-agent/example", "test"], cwd: "/workspace", timeoutMs: 500,
  },
};

test("pnpm reporting zero selected projects blocks the check even when it exits zero", async () => {
  for (const execution of [
    ok('No projects matched the filters in "/private/path"\n'),
    ok("No projects matched the filters in this workspace"),
    { ...ok("Scope: 0 of 2 workspace projects\n"),
      stderr: "Scope: all 2 workspace projects\nAlready up to date\nDone in 82ms using pnpm v12.3.4\n" },
    failed('No projects matched the filters in "/private/path"'),
  ]) {
    const { executor } = fakeExecutor(async () => execution);
    const result = await createValidationRunner(executor).run(plan([packageTest, check("later")]));
    assert.equal(result.status, "blocked");
    assert.equal(result.checks[0]?.status, "blocked");
    assert.equal(result.checks[0]?.exitCode, execution.exitCode);
    assert.match(result.reason!, /no.*project/iu);
    assert.doesNotMatch(result.reason!, /aborted|private/iu);
    assert.equal(result.checks[1]?.status, "skipped");
  }
});

test("pnpm setup failures are blocked before the package script runs", async () => {
  for (const diagnostic of [
    "ERR_PNPM_NO_OFFLINE_TARBALL Missing from /private/path",
    " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile",
    "Error: ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT\n\n  × None of the selected packages has a test script",
    "Scope: all 2 workspace projects\nError:   × installing dependencies\n  ╰─▶ Failed to resolve dependency tree",
    "Scope: all 2 workspace projects\nError:   × installing dependencies\n  ╰─▶ Failed to resolve dependency tree: Failed\n      to resolve dependency in package mirror",
  ]) {
    const { executor } = fakeExecutor(async () => failed(diagnostic));
    const result = await createValidationRunner(executor, { maxOutputBytes: 10 }).run(plan([packageTest]));
    assert.equal(result.status, "blocked");
    assert.equal(result.checks[0]?.status, "blocked");
    assert.doesNotMatch(result.reason!, /aborted|private/iu);
    assert.ok(Buffer.byteLength(result.checks[0]!.output!) <= 10);
  }
});

test("an offline pnpm worktree without its workspace dependency never reports a test failure", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "validation-unavailable-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "packages/example"), { recursive: true });
  await writeFile(join(cwd, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\noffline: true\n");
  await writeFile(join(cwd, "package.json"), JSON.stringify({ private: true }));
  await writeFile(join(cwd, "packages/example/package.json"), JSON.stringify({
    name: "@dev-agent/example",
    scripts: { test: 'node -e "process.exit(1)"' },
    dependencies: { "missing-test-fixture": "workspace:*" },
  }));
  // pnpm exec suppresses dependency verification for nested invocations.
  // Reproduce a clean launch without changing the parent test environment.
  const local = new LocalExecutor();
  const runner = createValidationRunner({
    run: (command, args, options) => local.run(command, args, {
      ...options, env: { pnpm_config_verify_deps_before_run: "install", pnpm_config_offline: "true" },
    }),
  });
  const result = await runner.run(plan([{
    ...packageTest, command: { ...packageTest.command, cwd, timeoutMs: 15_000 },
  }]));
  assert.equal(result.status, "blocked");
  assert.match(result.reason!, /dependencies/iu);
  assert.doesNotMatch(result.reason!, /validation-unavailable|missing-test-fixture/);
});

test("only a missing direct script executable is classified as a missing prerequisite", async () => {
  const trailer = "[ELIFECYCLE] Command failed with exit code 127.\nError: ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL";
  for (const [diagnostic, expected] of [
    ["$ tsc -p tsconfig.json\nsh: tsc: command not found", "blocked"],
    ["$ tsc -p tsconfig.json\nsh: 1: tsc: not found", "blocked"],
    ["$ node --test\nsh: tsc: command not found", "failed"],
    ["$ tsc -p tsconfig.json\nerror TS2307: Cannot find module 'foo'", "failed"],
  ]) {
    const { executor } = fakeExecutor(async () => failed(diagnostic + "\n" + trailer));
    const result = await createValidationRunner(executor).run(plan([packageTest]));
    assert.equal(result.status, expected);
  }
});

test("test output echoing package diagnostics does not hide genuine code failures", async () => {
  for (const execution of [
    failed("Error: Cannot find module 'project-module'\ncode: MODULE_NOT_FOUND"),
    failed("TAP version 13\nnot ok 1 - ERR_PNPM_NO_OFFLINE_TARBALL\n1..1"),
    failed("ERR_PNPM_OUTDATED_LOCKFILE\nError: ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL"),
    { ...failed("$ node --test\n[ELIFECYCLE] Command failed with exit code 1."), stdout: "ERR_PNPM_NO_OFFLINE_TARBALL" },
    { ...failed("$ node --test"), stdout: "$ tsc\nsh: tsc: command not found\n[ELIFECYCLE] Command failed with exit code 127." },
    { ...ok("No projects matched the filters in this workspace\n"), stderr: "$ node --test\n" },
    ok("Scope: 0 of 3 workspace projects\n✔ works (1ms)"),
    ok("ERR_PNPM_OUTDATED_LOCKFILE"),
  ]) {
    const { executor } = fakeExecutor(async () => execution);
    const result = await createValidationRunner(executor).run(plan([packageTest]));
    assert.equal(result.status, execution.exitCode ? "failed" : "passed");
  }
  const { executor } = fakeExecutor(async () => failed("ERR_PNPM_NO_OFFLINE_TARBALL"));
  assert.equal((await createValidationRunner(executor).run(plan([check("other")]))).status, "failed");
});

test("runner executes structured checks with cwd, timeout, signal, and passes", async () => {
  const { executor, calls } = fakeExecutor(async () => ok("passed"));
  const controller = new AbortController();
  const options: ValidationRunnerOptions = { maxOutputBytes: 1024 };
  const runner = createValidationRunner(executor, options);

  const result = await runner.run(plan([check("one")]), { signal: controller.signal });

  assert.equal(result.status, "passed");
  assert.equal(result.changeSetId, "cs-runner");
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0]?.status, "passed");
  assert.equal(result.checks[0]?.exitCode, 0);
  assert.equal(result.checks[0]?.output, "passed");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    command: "trusted-check",
    args: ["--check", "one"],
    options: {
      cwd: "/workspace",
      timeoutMs: 500,
      maxOutputBytes: 1024,
      signal: controller.signal,
    },
  });
});

test("a failed check stops later work and marks it skipped", async () => {
  const { executor, calls } = fakeExecutor(async () => failed("bad output"));
  const runner = createValidationRunner(executor);

  const result = await runner.run(plan([check("first"), check("second")]));

  assert.equal(result.status, "failed");
  assert.equal(calls.length, 1);
  assert.equal(result.checks[0]?.status, "failed");
  assert.equal(result.checks[0]?.output, "bad output");
  assert.equal(result.checks[1]?.status, "skipped");
  assert.match(result.checks[1]?.reason ?? "", /previous check failed/i);
  assert.match(result.summary, /failed/i);
});

test("a timed-out executor result is a failed check with an auditable reason", async () => {
  const { executor } = fakeExecutor(async () => ({
    stdout: "partial",
    stderr: "",
    exitCode: 124,
    timedOut: true,
    durationMs: 501,
  }));
  const runner = createValidationRunner(executor);

  const result = await runner.run(plan([check("slow")]));

  assert.equal(result.status, "failed");
  assert.equal(result.checks[0]?.status, "failed");
  assert.match(result.checks[0]?.reason ?? "", /timed out/i);
  assert.equal(result.checks[0]?.exitCode, 124);
});

test("abort before a check blocks validation without running a command", async () => {
  const { executor, calls } = fakeExecutor(async () => ok());
  const runner = createValidationRunner(executor);
  const controller = new AbortController();
  controller.abort();

  const result = await runner.run(plan([check("one"), check("two")]), {
    signal: controller.signal,
  });

  assert.equal(result.status, "blocked");
  assert.equal(calls.length, 0);
  assert.equal(result.checks[0]?.status, "blocked");
  assert.equal(result.checks[1]?.status, "skipped");
  assert.match(result.reason ?? "", /aborted/i);
});

test("an executor abort during a check blocks that check and skips the rest", async () => {
  const controller = new AbortController();
  const { executor, calls } = fakeExecutor(async (_command, _args, options) => {
    controller.abort();
    options?.signal?.throwIfAborted();
    return ok();
  });
  const runner = createValidationRunner(executor);

  const result = await runner.run(plan([check("one"), check("two")]), {
    signal: controller.signal,
  });

  assert.equal(result.status, "blocked");
  assert.equal(calls.length, 1);
  assert.equal(result.checks[0]?.status, "blocked");
  assert.equal(result.checks[1]?.status, "skipped");
});

test("an aborted check also respects the configured output bound", async () => {
  const controller = new AbortController();
  const { executor } = fakeExecutor(async () => {
    controller.abort();
    return ok("0123456789abcdef");
  });
  const runner = createValidationRunner(executor, { maxOutputBytes: 8 });

  const result = await runner.run(plan([check("aborted")]), { signal: controller.signal });

  assert.equal(result.status, "blocked");
  assert.ok(Buffer.byteLength(result.checks[0]?.output ?? "", "utf8") <= 8);
});

test("runner bounds captured output and never turns it into a shell command", async () => {
  const { executor, calls } = fakeExecutor(async () => ok("0123456789abcdef"));
  const options: ValidationRunnerOptions = { maxOutputBytes: 8 };
  const runner = createValidationRunner(executor, options);

  const result = await runner.run(
    plan([
      {
        ...check("safe"),
        command: {
          ...check("safe").command,
          args: ["--literal", "$(rm -rf /)", "; echo injected"],
        },
      },
    ])
  );

  assert.equal(result.status, "passed");
  assert.ok(Buffer.byteLength(result.checks[0]?.output ?? "", "utf8") <= 8);
  assert.deepEqual(calls[0]?.args, ["--literal", "$(rm -rf /)", "; echo injected"]);
});

test("empty and blocked plans do not call the executor", async () => {
  const { executor, calls } = fakeExecutor(async () => ok());
  const runner = createValidationRunner(executor);

  const skipped = await runner.run(plan([]));
  const blocked = await runner.run(
    {
      ...plan([], "blocked"),
      reason: "unsafe review path",
    }
  );

  assert.equal(skipped.status, "skipped");
  assert.equal(blocked.status, "blocked");
  assert.equal(calls.length, 0);
  assert.match(blocked.reason ?? "", /unsafe review path/);
});
