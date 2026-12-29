import type { Executor, ExecutorResult } from "@dev-agent/executor";
import { stripVTControlCharacters } from "node:util";
import type {
  ValidationCheck,
  ValidationCheckResult,
  ValidationPlan,
  ValidationResult,
  ValidationRunOptions,
  ValidationRunner,
  ValidationStatus,
} from "@dev-agent/agent-core";

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Match top-level pnpm setup diagnostics only. A test may echo these words;
 * script banners, test output or lifecycle failures make that ambiguous.
 * Neither paths nor raw diagnostics belong in the public reason.
 */
export function pnpmValidationBlockReason(
  check: ValidationCheck,
  exitCode: number | undefined,
  output: string | undefined,
): string | undefined {
  if (check.command.executable !== "pnpm" || !output || output.length > DEFAULT_MAX_OUTPUT_BYTES) return undefined;
  const [first, ...body] = stripVTControlCharacters(output).split(/\r?\n/u)
    .filter(line => line.trim() &&
      !/^(?:Scope: all \d+ workspace projects|Already up to date|Done in [\d.]+m?s using pnpm v[\d.]+|Lockfile is up to date, resolution step is skipped)$/u.test(line.trim()));
  const message = first?.trim();
  if (!message) return undefined;
  if (check.command.args.includes("--filter") && !body.length
    && /^(?:Scope: 0 of \d+ workspace projects|No projects matched the filters(?: in (?:this workspace|"[^"]+"))?)$/u.test(message)) {
    return "pnpm selected no workspace projects for this check";
  }
  if (exitCode !== 1) return undefined;
  // A missing direct tool is different from a running script failing to
  // resolve an import or a nested subprocess. Require all three signals.
  const tool = /^\$ ([a-z0-9._-]+)(?:\s|$)/iu.exec(message)?.[1];
  const missing = /^(?:\/bin\/)?sh: (?:\d+: )?([a-z0-9._-]+): (?:command )?not found$/iu.exec(body[0] ?? "")?.[1];
  if (tool && missing === tool && body[1] === "[ELIFECYCLE] Command failed with exit code 127."
    && body.slice(2).every(line => line === "Error: ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL" || /^\s*[×│╰]/u.test(line))) {
    return "pnpm could not start the package script executable";
  }
  // pnpm 12 formats wrapped diagnostic lines with six spaces.
  if (body.some(line => !/^(?:\s*[×│╰]| {6}\S)/u.test(line))) return undefined;
  if (/^(?:Error:\s*|\[)?ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT(?:\]|\s|$)/u.test(message)) {
    return "pnpm could not find the requested package script";
  }
  if (/^(?:Error:\s*|\[)?ERR_PNPM_(?:NO_OFFLINE_TARBALL|NO_OFFLINE_META|OUTDATED_LOCKFILE|NO_LOCKFILE|LOCKFILE_CONFIG_MISMATCH)(?:\]|\s|$)/u.test(message)
    || (/^Error:\s+× installing dependencies$/u.test(message) && body[0]?.trimStart().startsWith("╰─▶ Failed to resolve dependency"))) {
    return "pnpm could not prepare the workspace dependencies";
  }
  return undefined;
}

export interface ValidationRunnerOptions {
  /** Maximum UTF-8 bytes retained from stdout/stderr for one check. */
  readonly maxOutputBytes?: number;
  /** Stop after the first failed check and mark the rest skipped. */
  readonly stopOnFailure?: boolean;
}

/**
 * Runs the structured commands emitted by `deriveValidationPlan`.
 *
 * The runner deliberately accepts an Executor rather than a shell command
 * string. The executor remains responsible for process-group termination,
 * Rust cancellation, cwd validation, and its own output quota.
 */
export function createValidationRunner(
  executor: Executor,
  options: ValidationRunnerOptions = {}
): ValidationRunner {
  const maxOutputBytes = positiveInteger(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
  const stopOnFailure = options.stopOnFailure ?? true;

  return {
    run: (plan, runOptions) =>
      runValidation(executor, plan, runOptions, maxOutputBytes, stopOnFailure),
  };
}

async function runValidation(
  executor: Executor,
  plan: ValidationPlan,
  runOptions: ValidationRunOptions | undefined,
  maxOutputBytes: number,
  stopOnFailure: boolean
): Promise<ValidationResult> {
  const startedAt = Date.now();
  if (plan.status !== "ready" || plan.checks.length === 0) {
    const status: ValidationStatus = plan.status === "blocked" ? "blocked" : "skipped";
    return {
      validationId: plan.validationId,
      changeSetId: plan.changeSetId,
      status,
      checks: [],
      durationMs: elapsedSince(startedAt),
      summary: plan.summary,
      ...(plan.reason === undefined ? {} : { reason: plan.reason }),
    };
  }

  const results: ValidationCheckResult[] = [];
  let blockReason = "validation was aborted";
  const signal = runOptions?.signal;
  for (let index = 0; index < plan.checks.length; index += 1) {
    const check = plan.checks[index]!;
    if (signal?.aborted) {
      results.push(blockedResult(check, "validation aborted before check started"));
      appendSkipped(results, plan.checks, index + 1, "validation aborted before check started");
      break;
    }

    const checkStartedAt = Date.now();
    try {
      const execution = await executor.run(
        check.command.executable,
        check.command.args,
        {
          cwd: check.command.cwd,
          timeoutMs: check.command.timeoutMs,
          maxOutputBytes,
          signal,
        }
      );

      if (signal?.aborted) {
        results.push(
          blockedResult(
            check,
            "validation aborted while the check was running",
            elapsedSince(checkStartedAt),
            execution,
            undefined,
            maxOutputBytes
          )
        );
        appendSkipped(results, plan.checks, index + 1, "validation aborted before check started");
        break;
      }

      const checkResult = resultFromExecution(check, execution, elapsedSince(checkStartedAt), maxOutputBytes);
      results.push(checkResult);
      if (checkResult.status === "blocked" && checkResult.reason) blockReason = checkResult.reason;
      if (stopOnFailure && (checkResult.status === "failed" || checkResult.status === "blocked")) {
        appendSkipped(results, plan.checks, index + 1, checkResult.status === "blocked"
          ? "skipped because a previous check was blocked" : "skipped because a previous check failed");
        break;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (signal?.aborted || isAbortError(error)) {
        results.push(
          blockedResult(
            check,
            "validation aborted while the check was running",
            elapsedSince(checkStartedAt),
            undefined,
            message,
            maxOutputBytes
          )
        );
        appendSkipped(results, plan.checks, index + 1, "validation aborted before check started");
        break;
      }

      const failedResult: ValidationCheckResult = {
        ...check,
        status: "failed",
        durationMs: elapsedSince(checkStartedAt),
        error: message,
        reason: `check execution failed: ${message}`,
      };
      results.push(failedResult);
      if (stopOnFailure) {
        appendSkipped(results, plan.checks, index + 1, "skipped because a previous check failed");
        break;
      }
    }
  }

  const status = overallStatus(results);
  return {
    validationId: plan.validationId,
    changeSetId: plan.changeSetId,
    status,
    checks: results,
    durationMs: elapsedSince(startedAt),
    summary: summarize(status, results),
    ...(status === "blocked" ? { reason: blockReason } : {}),
  };
}

function resultFromExecution(
  check: ValidationCheck,
  execution: ExecutorResult,
  durationMs: number,
  maxOutputBytes: number
): ValidationCheckResult {
  const timedOut = execution.timedOut === true;
  if (!timedOut && check.command.executable === "pnpm") {
    const block = pnpmValidationBlockReason(check, execution.exitCode, execution.stdout + "\n" + execution.stderr);
    if (block) return blockedResult(check, block, durationMs, execution, undefined, maxOutputBytes);
  }
  const failed = timedOut || execution.exitCode !== 0;
  const reason = timedOut
    ? `check timed out after ${check.command.timeoutMs}ms`
    : execution.exitCode === 0
      ? undefined
      : `check exited with code ${execution.exitCode}`;
  const output = boundedOutput(execution, maxOutputBytes);
  return {
    ...check,
    status: failed ? "failed" : "passed",
    durationMs: execution.durationMs ?? durationMs,
    exitCode: execution.exitCode,
    ...(output === "" ? {} : { output }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function blockedResult(
  check: ValidationCheck,
  reason: string,
  durationMs = 0,
  execution?: ExecutorResult,
  error?: string,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES
): ValidationCheckResult {
  const output = execution ? boundedOutput(execution, maxOutputBytes) : "";
  return {
    ...check,
    status: "blocked",
    durationMs: execution?.durationMs ?? durationMs,
    ...(execution?.exitCode === undefined ? {} : { exitCode: execution.exitCode }),
    ...(output === "" ? {} : { output }),
    ...(error === undefined ? {} : { error }),
    reason,
  };
}

function appendSkipped(
  results: ValidationCheckResult[],
  checks: readonly ValidationCheck[],
  startIndex: number,
  reason: string
): void {
  for (let index = startIndex; index < checks.length; index += 1) {
    results.push({
      ...checks[index]!,
      status: "skipped",
      durationMs: 0,
      reason,
    });
  }
}

function overallStatus(results: readonly ValidationCheckResult[]): ValidationStatus {
  if (results.some((result) => result.status === "blocked")) {
    return "blocked";
  }
  if (results.some((result) => result.status === "failed")) {
    return "failed";
  }
  if (results.length === 0 || results.every((result) => result.status === "skipped")) {
    return "skipped";
  }
  return "passed";
}

function summarize(status: ValidationStatus, results: readonly ValidationCheckResult[]): string {
  const passed = results.filter((result) => result.status === "passed").length;
  const failed = results.filter((result) => result.status === "failed").length;
  const skipped = results.filter((result) => result.status === "skipped").length;
  const blocked = results.filter((result) => result.status === "blocked").length;
  const details = [
    passed > 0 ? `${passed} passed` : undefined,
    failed > 0 ? `${failed} failed` : undefined,
    skipped > 0 ? `${skipped} skipped` : undefined,
    blocked > 0 ? `${blocked} blocked` : undefined,
  ].filter((detail): detail is string => detail !== undefined);
  return `validation ${status}: ${details.join(", ") || "no checks"}`;
}

function boundedOutput(execution: ExecutorResult, maxOutputBytes: number): string {
  const parts = [execution.stdout, execution.stderr].filter((part) => part.length > 0);
  return truncateUtf8(parts.join(parts.length > 1 ? "\n" : ""), maxOutputBytes);
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let output = "";
  for (const character of value) {
    const candidate = output + character;
    if (Buffer.byteLength(candidate, "utf8") > maxBytes) {
      break;
    }
    output = candidate;
  }
  return output;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && value! > 0 ? value! : fallback;
}

function elapsedSince(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR");
}
