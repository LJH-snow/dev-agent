import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { ValidationCheck, ValidationCheckResult, ValidationResult } from "@dev-agent/agent-core";
import { pnpmValidationBlockReason } from "@dev-agent/tools/validation-runner";

const git = promisify(execFile);
const maxCases = 2048;

export type CheckDelta = "added" | "fixed" | "existing" | "unknown" | "passed";
type Outcome = "passed" | "failed" | "unknown";
interface Counts {
  added: number;
  fixed: number;
  existing: number;
  unknown: number;
}
interface TestTotals {
  passed: number;
  failed: number;
}

export interface BaselineSummary {
  readonly status: "captured" | "compared" | "inconclusive";
  readonly capturedAt?: string;
  readonly checks?: Counts;
  readonly tests?: Counts;
  readonly testTotals?: { before: TestTotals; after: TestTotals };
  readonly reason?: "workspace-changed" | "plan-changed" | "incomplete" | "cancelled" | "partial-run";
}

export interface BaselineComparison {
  readonly summary: BaselineSummary;
  readonly rows?: readonly { baseline: CheckDelta; newTestFailures?: number }[];
}

// Never retain a command, output, test name, path or repository identifier.
export interface TaskBaseline {
  readonly capturedAt: string;
  readonly workspaceKey: string;
  readonly planKey: string;
  readonly checks: readonly { outcome: Outcome; tests?: ReadonlyMap<string, Outcome> }[];
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

/** The caller resolves the registered worktree. Bind the baseline to its branch and exact HEAD. */
export async function baselineWorkspace(
  cwd: string | undefined,
  expectedPaths?: readonly string[],
): Promise<{ key: string; clean: boolean } | undefined> {
  if (!cwd) return undefined;
  try {
    const { stdout } = await git("git", [
      "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch",
      "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none",
    ], { cwd, timeout: 10_000, maxBuffer: 1024 * 1024 });
    const [head, branch, ...records] = stdout.split("\0");
    if (!head || !/^# branch\.oid (?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)
      || !branch?.startsWith("# branch.head ") || branch === "# branch.head (detached)") return undefined;
    const changes = records.filter(line => line !== "" && !line.startsWith("# "));
    if (expectedPaths) {
      // Porcelain v2 uses eight fields before a tracked path. With -z the
      // remainder is the literal filename, including spaces and newlines.
      const allowed = new Set(expectedPaths);
      for (const record of changes) {
        const path = record.startsWith("? ") ? record.slice(2) : /^1 (?:[^ ]+ ){7}(.+)$/su.exec(record)?.[1];
        if (!path || !allowed.has(path)) return undefined;
      }
    }
    return { key: digest([await realpath(cwd), head, branch]), clean: !changes.length };
  } catch {
    return undefined;
  }
}

export function validBaselinePaths(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.length <= 512 && new Set(paths).size === paths.length
    && paths.every((path) => typeof path === "string" && path.length <= 4096
      && !/^[\-:]|[\\\u0000-\u001f\u007f*?\[\]]|^[a-z]:/iu.test(path)
      && path.split("/").every((part) => part !== "" && part !== ".." && part !== "." && part !== ".git"));
}

export async function inWorkspace(workspace: string, checks: readonly ValidationCheck[]): Promise<boolean> {
  try {
    const root = await realpath(workspace);
    for (const dir of new Set(checks.map((check) => check.command.cwd))) {
      if (!isAbsolute(dir)) return false;
      const path = relative(root, await realpath(dir));
      if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function planKey(policy: string, paths: readonly string[], checks: readonly ValidationCheck[]): string | undefined {
  if (!validBaselinePaths(paths) || !checks.length || checks.length > 256
    || new Set(checks.map(({ id }) => id)).size !== checks.length) return undefined;
  return digest([policy, [...paths].sort(), checks.map(({ id, command }) =>
    [id, command.executable, command.args, command.cwd, command.timeoutMs])]);
}

function outcome(check: ValidationCheckResult): Outcome {
  if (check.error || /timed out|aborted|cancelled/iu.test(check.reason ?? "")) return "unknown";
  if (pnpmValidationBlockReason(check, check.exitCode, check.output)) return "unknown";
  if (check.status === "passed" && (check.exitCode === undefined || check.exitCode === 0)) return "passed";
  if (check.status === "failed" && check.exitCode !== undefined && check.exitCode > 0 && check.exitCode < 124) return "failed";
  return "unknown";
}

// Only accept a complete flat Node report. No inference from stderr snippets,
// suite-level summaries, duplicate names, nested suites, skipped or truncated runs.
function testCases(output: string | undefined, state: Outcome, budget: number): ReadonlyMap<string, Outcome> | undefined {
  if (!output || state === "unknown" || budget < 1 || Buffer.byteLength(output) >= 64 * 1024) return undefined;
  const lines = output.split(/\r?\n/u);
  const summaries = lines.filter((line) => /^(?:#|ℹ) tests \d+$/u.test(line));
  if (summaries.length !== 1) return undefined;
  const end = lines.indexOf(summaries[0]!);
  const tap = summaries[0]!.startsWith("#");
  const rows = new Map<string, Outcome>();
  let failed = 0;
  for (const line of lines.slice(0, end)) {
    const match = tap
      ? /^(not ok|ok) (\d+) - (.+)$/u.exec(line)
      : /^([✔✖]) (.+) \([0-9.]+ms\)$/u.exec(line);
    if (!match) continue;
    const name = tap ? match[3]! : match[2]!;
    if (rows.size >= budget || (tap && Number(match[2]) !== rows.size + 1) || name.length > 1024) return undefined;
    const key = digest(name);
    if (rows.has(key)) return undefined;
    const bad = match[1] === "not ok" || match[1] === "✖";
    rows.set(key, bad ? "failed" : "passed");
    if (bad) failed++;
  }
  if (!rows.size || (failed > 0) !== (state === "failed")) return undefined;
  if (tap && (lines[end - 1] !== `1..${rows.size}` || !lines.includes("TAP version 13"))) return undefined;
  const marker = tap ? "#" : "ℹ";
  const summary = [`tests ${rows.size}`, "suites 0", `pass ${rows.size - failed}`, `fail ${failed}`,
    "cancelled 0", "skipped 0", "todo 0"];
  if (!summary.every((line, i) => lines[end + i] === `${marker} ${line}`)
    || !/^(?:#|ℹ) duration_ms \d+(?:\.\d+)?$/u.test(lines[end + summary.length] ?? "")) return undefined;
  return rows;
}

function observe(result: ValidationResult): TaskBaseline["checks"] {
  let budget = maxCases;
  return result.checks.map((check) => {
    const state = outcome(check);
    const tests = testCases(check.output, state, budget);
    budget -= tests?.size ?? 0;
    return { outcome: state, tests };
  });
}

export function recordBaseline(workspaceKey: string, key: string, result: ValidationResult): TaskBaseline | undefined {
  if (result.status !== "passed" && result.status !== "failed") return undefined;
  const checks = observe(result);
  if (!checks.some((check) => check.outcome !== "unknown")) return undefined;
  return { workspaceKey, planKey: key, checks, capturedAt: new Date().toISOString() };
}

function classify(before: Outcome | undefined, after: Outcome | undefined, counts: Counts): CheckDelta {
  if (!before || before === "unknown" || !after || after === "unknown") {
    counts.unknown++;
    return "unknown";
  }
  if (before === "passed" && after === "passed") return "passed";
  const delta = after === "passed" ? "fixed" : before === "passed" ? "added" : "existing";
  counts[delta]++;
  return delta;
}

export function compareBaseline(
  before: TaskBaseline,
  workspaceKey: string | undefined,
  key: string | undefined,
  result: ValidationResult,
): BaselineComparison {
  const { capturedAt } = before;
  if (before.workspaceKey !== workspaceKey) {
    return { summary: { status: "inconclusive", capturedAt, reason: "workspace-changed" } };
  }
  if (before.planKey !== key) {
    return { summary: { status: "inconclusive", capturedAt, reason: "plan-changed" } };
  }
  const checks = { added: 0, fixed: 0, existing: 0, unknown: 0 };
  const tests = { ...checks };
  const testTotals = { before: { passed: 0, failed: 0 }, after: { passed: 0, failed: 0 } };
  let hasTests = false;
  let missingReport = false;
  const rows = observe(result).map((next, i) => {
    const previous = before.checks[i]!;
    const baseline = classify(previous.outcome, next.outcome, checks);
    if (!previous.tests || !next.tests) {
      if (previous.tests || next.tests || /(?:^|:)test$/u.test(result.checks[i]!.id)) missingReport = true;
      return { baseline };
    }
    hasTests = true;
    const added = tests.added;
    for (const [id, state] of previous.tests) {
      if (state !== "unknown") testTotals.before[state]++;
      classify(state, next.tests.get(id), tests);
    }
    for (const [id, state] of next.tests) {
      if (state !== "unknown") testTotals.after[state]++;
      if (state === "failed" && !previous.tests.has(id)) tests.unknown++;
    }
    return { baseline, newTestFailures: tests.added - added };
  });
  const incomplete = checks.unknown > 0 || tests.unknown > 0 || (hasTests && missingReport)
    || result.status === "blocked" || result.status === "skipped";
  return {
    summary: {
      capturedAt, checks, ...(hasTests ? { tests, testTotals } : {}),
      ...(incomplete ? { status: "inconclusive", reason: "incomplete" } : { status: "compared" }),
    },
    rows,
  };
}
