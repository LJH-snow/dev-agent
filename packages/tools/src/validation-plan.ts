import { isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  createValidationId,
  type ValidationCheck,
  type ValidationCommand,
  type ValidationPlan,
  type ValidationPlanStatus,
  type ValidationPrepareOptions,
} from "@dev-agent/agent-core";
import type { ChangeSetReview } from "./change-set.js";

const DEFAULT_TYPECHECK_TIMEOUT_MS = 120_000;
const DEFAULT_TEST_TIMEOUT_MS = 180_000;
const DEFAULT_RUST_TIMEOUT_MS = 300_000;
const DEFAULT_DIFF_CHECK_TIMEOUT_MS = 30_000;
const FAST_TYPECHECK_TIMEOUT_MS = 60_000;
const FAST_TEST_TIMEOUT_MS = 120_000;
const FAST_RUST_TIMEOUT_MS = 60_000;
const STRICT_WORKSPACE_TYPECHECK_TIMEOUT_MS = 300_000;
const STRICT_WORKSPACE_TEST_TIMEOUT_MS = 600_000;

export const VALIDATION_POLICIES = ["fast", "default", "strict"] as const;
export type ValidationPolicy = (typeof VALIDATION_POLICIES)[number];

export interface ValidationPolicyConfig {
  readonly policy: ValidationPolicy;
}

/** The only validation-related settings accepted from a host config file. */
export interface ValidationPolicySettings {
  readonly validation?: ValidationPolicyConfig;
  /** Backward-compatible flat spelling for hosts that prefer scalar settings. */
  readonly validationPolicy?: ValidationPolicy;
}

export interface ValidationPlanTimeouts {
  readonly typecheckMs?: number;
  readonly testMs?: number;
  readonly rustMs?: number;
  readonly diffCheckMs?: number;
}

export interface ValidationPlanContext {
  readonly workingDirectory: string;
  /** Set false when the workspace is not a Git checkout. */
  readonly isGitRepository?: boolean;
  readonly timeouts?: ValidationPlanTimeouts;
  readonly policy?: ValidationPolicy;
  /** Optional fresh identity for an explicit validation rerun. */
  readonly validationId?: ValidationPrepareOptions["validationId"];
}

/** Parses a policy name and rejects any value outside the code-defined set. */
export function parseValidationPolicy(value: unknown): ValidationPolicy {
  if (typeof value !== "string") {
    throw new Error("validation policy must be one of: fast, default, strict");
  }
  const normalized = value.trim().toLowerCase();
  if ((VALIDATION_POLICIES as readonly string[]).includes(normalized)) {
    return normalized as ValidationPolicy;
  }
  throw new Error(`unknown validation policy '${value}'. Use fast, default, or strict`);
}

/**
 * Normalizes the validation portion of a host config. The nested object is
 * intentionally allowlisted: no executable, shell, args, cwd, diff, or check
 * definition can enter the planner through configuration.
 */
export function normalizeValidationPolicySettings(input: unknown): ValidationPolicySettings {
  if (!isRecord(input)) {
    return {};
  }

  let validation: ValidationPolicyConfig | undefined;
  if (Object.prototype.hasOwnProperty.call(input, "validation")) {
    const raw = input.validation;
    if (!isRecord(raw)) {
      throw new Error("validation config must be an object containing only policy");
    }
    const unsupported = Object.keys(raw).filter((key) => key !== "policy");
    if (unsupported.length > 0) {
      throw new Error(
        `validation config only supports policy; unsupported fields: ${unsupported.join(", ")}`
      );
    }
    if (!Object.prototype.hasOwnProperty.call(raw, "policy")) {
      throw new Error("validation config requires a policy name");
    }
    validation = { policy: parseValidationPolicy(raw.policy) };
  }

  let validationPolicy: ValidationPolicy | undefined;
  if (Object.prototype.hasOwnProperty.call(input, "validationPolicy")) {
    validationPolicy = parseValidationPolicy(input.validationPolicy);
  }

  if (validation && validationPolicy && validation.policy !== validationPolicy) {
    throw new Error("validation and validationPolicy must select the same policy");
  }

  return {
    ...(validation === undefined ? {} : { validation }),
    ...(validationPolicy === undefined ? {} : { validationPolicy }),
  };
}

/** Resolves environment, flat config, nested config, then the safe default. */
export function resolveValidationPolicy(
  settings: ValidationPolicySettings | undefined = {},
  env: Readonly<Record<string, string | undefined>> = process.env
): ValidationPolicy {
  const fromEnv = env.DEV_AGENT_VALIDATION_POLICY;
  if (fromEnv !== undefined) {
    return parseValidationPolicy(fromEnv);
  }
  const normalized = normalizeValidationPolicySettings(settings);
  return normalized.validationPolicy ?? normalized.validation?.policy ?? "default";
}

interface PackageScope {
  readonly name: string;
  readonly hasSource: boolean;
  readonly hasTests: boolean;
}

interface NormalizedReviewFile {
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly changed: boolean;
}

const TYPESCRIPT_FILE = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const DOC_OR_CONFIG_FILE = /(?:^|\/)(?:README(?:\.[^.]+)?|CHANGELOG(?:\.[^.]+)?|docs\/)|\.(?:md|mdx|txt|ya?ml|json|toml|ini|conf)$/i;

/**
 * Derives a deterministic, structured validation plan from review metadata.
 * No diff text or model-provided command is ever copied into a command.
 */
export function deriveValidationPlan(
  review: ChangeSetReview,
  context: ValidationPlanContext
): ValidationPlan {
  const root = resolve(context.workingDirectory);
  const policy = parseValidationPolicy(context.policy ?? "default");
  const timeouts = resolveTimeouts(policy, context.timeouts);
  const normalized = normalizeReviewFiles(review, root);
  const validationId = context.validationId ?? createValidationId(review.changeSetId);

  if (normalized.status !== "ready") {
    return planWithoutChecks(
      validationId,
      review.changeSetId,
      normalized.status,
      normalized.reason
    );
  }

  const changedFiles = normalized.files.filter((file) => file.changed);
  if (changedFiles.length === 0) {
    return planWithoutChecks(
      validationId,
      review.changeSetId,
      "skipped",
      "no changed files require validation"
    );
  }

  const packages = new Map<string, PackageScope>();
  let hasRust = false;
  const diffPaths: string[] = [];

  for (const file of changedFiles) {
    const packageScope = packageScopeFor(file.path);
    if (packageScope) {
      // A pnpm filter is a selector even when passed as one argv element.
      // Only exact workspace names may participate in validation.
      if (!/^@[a-z0-9_-]+\/[a-z0-9_][a-z0-9._-]{0,80}$/iu.test(packageScope.name)
        || packageScope.name.includes("...")) {
        return planWithoutChecks(validationId, review.changeSetId, "blocked", "invalid workspace package selector");
      }
      const previous = packages.get(packageScope.name);
      packages.set(packageScope.name, {
        name: packageScope.name,
        hasSource: (previous?.hasSource ?? false) || packageScope.hasSource,
        hasTests: (previous?.hasTests ?? false) || packageScope.hasTests,
      });
    }
    if (isRustRuntimePath(file.path)) {
      hasRust = true;
    }
    if (context.isGitRepository !== false && isDiffCheckPath(file.path)) {
      diffPaths.push(file.path);
    }
  }

  const checks: ValidationCheck[] = [];
  const packageNames = [...packages.keys()].sort(compareLexically);
  for (const packageName of packageNames) {
    const scope = packages.get(packageName)!;
    if (scope.hasSource) {
      checks.push(packageCheck(packageName, "typecheck", root, timeouts.typecheckMs));
    }
    // Fast mode still validates a test-only change, but does not run a full
    // package test suite after a source change.
    if ((scope.hasTests || scope.hasSource) && (!scope.hasSource || policy !== "fast")) {
      checks.push(packageCheck(packageName, "test", root, timeouts.testMs));
    }
  }

  if (hasRust) {
    const rustCwd = join(root, "runtime", "rust");
    checks.push(
      check("rust:fmt", "Format-check the Rust runtime", {
        executable: "cargo",
        args: ["fmt", "--check"],
        cwd: rustCwd,
        timeoutMs: timeouts.rustMs,
      })
    );
    if (policy !== "fast") {
      checks.push(
        check("rust:clippy", "Lint the Rust runtime", {
          executable: "cargo",
          args: ["clippy", "--all-targets", "--", "-D", "warnings"],
          cwd: rustCwd,
          timeoutMs: timeouts.rustMs,
        }),
        check("rust:test", "Test the Rust runtime", {
          executable: "cargo",
          args: ["test"],
          cwd: rustCwd,
          timeoutMs: timeouts.rustMs,
        })
      );
    }
  }

  if (policy === "strict" && changedFiles.some((file) =>
    packages.has(packageScopeFor(file.path)?.name ?? "") ||
    hasRustPathOrWorkspaceConfig(file.path)
  )) {
    checks.push(
      check("workspace:typecheck", "Typecheck the entire workspace", {
        executable: "pnpm",
        args: ["typecheck"],
        cwd: root,
        timeoutMs: STRICT_WORKSPACE_TYPECHECK_TIMEOUT_MS,
      }),
      check("workspace:test", "Test the entire workspace", {
        executable: "pnpm",
        args: ["test"],
        cwd: root,
        timeoutMs: STRICT_WORKSPACE_TEST_TIMEOUT_MS,
      })
    );
  }

  diffPaths.sort(compareLexically);
  if (diffPaths.length > 0) {
    checks.push(
      check("workspace:diff-check", "Check changed paths for whitespace errors", {
        executable: "git",
        args: ["diff", "--check", "--", ...diffPaths],
        cwd: root,
        timeoutMs: timeouts.diffCheckMs,
      })
    );
  }

  if (checks.length === 0) {
    return planWithoutChecks(
      validationId,
      review.changeSetId,
      "skipped",
      "no safe validation checks could be derived from the changed paths"
    );
  }

  return {
    validationId,
    changeSetId: review.changeSetId,
    status: "ready",
    checks,
    summary: `${checks.length} validation check${checks.length === 1 ? "" : "s"} planned`,
  };
}

function normalizeReviewFiles(
  review: ChangeSetReview,
  root: string
):
  | { readonly status: "ready"; readonly files: readonly NormalizedReviewFile[] }
  | { readonly status: Exclude<ValidationPlanStatus, "ready">; readonly reason: string } {
  const seen = new Set<string>();
  const files: NormalizedReviewFile[] = [];

  for (const file of review.files) {
    if (file.path.includes("\0")) {
      return { status: "blocked", reason: `review path contains a NUL byte: ${file.path}` };
    }
    const target = resolve(root, file.path);
    const relativePath = relative(root, target);
    if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
      return {
        status: "blocked",
        reason: `review path is outside the working directory or not relative: ${file.path}`,
      };
    }
    const normalizedPath = relativePath.split(sep).join("/");
    if (seen.has(normalizedPath)) {
      return { status: "blocked", reason: `duplicate path in review: ${normalizedPath}` };
    }
    seen.add(normalizedPath);
    files.push({
      path: normalizedPath,
      kind: file.kind,
      changed: file.kind === "directory"
        ? !file.beforeExists || !file.afterExists || file.beforeHash !== file.afterHash
        : file.beforeExists !== file.afterExists || file.beforeHash !== file.afterHash,
    });
  }

  return { status: "ready", files };
}

function packageScopeFor(path: string): PackageScope | undefined {
  const match = /^(?:packages|apps)\/([^/]+)(?:\/|$)/.exec(path);
  if (!match) {
    return undefined;
  }
  const directory = match[1]!;
  // The published CLI uses a separate scope. Never take a selector from a
  // reviewed or modified manifest.
  const packageName = path.startsWith("apps/cli/") ? "@agent_cli/cli" : `@dev-agent/${directory}`;
  const rest = path.slice(match[0].length);
  const isTest = TEST_FILE.test(rest);
  const isSource = TYPESCRIPT_FILE.test(rest) || /^(?:package\.json|tsconfig(?:\.[^/]+)?\.json)$/.test(rest);
  if (!isSource && !isTest) {
    return undefined;
  }
  return { name: packageName, hasSource: isSource && !isTest, hasTests: isTest };
}

function isRustRuntimePath(path: string): boolean {
  return /^(?:runtime\/rust\/.*\.(?:rs)|runtime\/rust\/Cargo\.(?:toml|lock))$/i.test(path);
}

function isDiffCheckPath(path: string): boolean {
  return DOC_OR_CONFIG_FILE.test(path) && !packageScopeFor(path) && !isRustRuntimePath(path);
}

function packageCheck(
  packageName: string,
  script: "typecheck" | "test",
  cwd: string,
  timeoutMs: number
): ValidationCheck {
  return check(
    `package:${packageName}:${script}`,
    `${script === "typecheck" ? "Typecheck" : "Test"} ${packageName}`,
    {
      executable: "pnpm",
      args: ["--filter", packageName, script],
      cwd,
      timeoutMs,
    }
  );
}

function check(id: string, label: string, command: ValidationCommand): ValidationCheck {
  return { id, label, command };
}

interface ResolvedValidationTimeouts {
  readonly typecheckMs: number;
  readonly testMs: number;
  readonly rustMs: number;
  readonly diffCheckMs: number;
}

function resolveTimeouts(
  policy: ValidationPolicy,
  requested: ValidationPlanTimeouts | undefined
): ResolvedValidationTimeouts {
  const defaults = policy === "fast"
    ? {
        typecheckMs: FAST_TYPECHECK_TIMEOUT_MS,
        testMs: FAST_TEST_TIMEOUT_MS,
        rustMs: FAST_RUST_TIMEOUT_MS,
        diffCheckMs: DEFAULT_DIFF_CHECK_TIMEOUT_MS,
      }
    : {
        typecheckMs: DEFAULT_TYPECHECK_TIMEOUT_MS,
        testMs: DEFAULT_TEST_TIMEOUT_MS,
        rustMs: DEFAULT_RUST_TIMEOUT_MS,
        diffCheckMs: DEFAULT_DIFF_CHECK_TIMEOUT_MS,
      };
  return {
    typecheckMs: boundedTimeout("typecheckMs", requested?.typecheckMs, defaults.typecheckMs, defaults.typecheckMs),
    testMs: boundedTimeout("testMs", requested?.testMs, defaults.testMs, defaults.testMs),
    rustMs: boundedTimeout("rustMs", requested?.rustMs, defaults.rustMs, defaults.rustMs),
    diffCheckMs: boundedTimeout(
      "diffCheckMs",
      requested?.diffCheckMs,
      defaults.diffCheckMs,
      defaults.diffCheckMs
    ),
  };
}

function boundedTimeout(
  name: keyof ValidationPlanTimeouts,
  value: number | undefined,
  fallback: number,
  maximum: number
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`invalid validation timeout ${name}: value must be a positive integer`);
  }
  if (value > maximum) {
    throw new Error(`validation timeout ${name} exceeds maximum ${maximum}ms`);
  }
  return value;
}

function hasRustPathOrWorkspaceConfig(path: string): boolean {
  return isRustRuntimePath(path) ||
    path === "package.json" ||
    path === "pnpm-lock.yaml" ||
    path === "pnpm-workspace.yaml" ||
    /^tsconfig(?:\.[^/]+)?\.json$/i.test(path) ||
    path.startsWith("configs/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function planWithoutChecks(
  validationId: string,
  changeSetId: string,
  status: Exclude<ValidationPlanStatus, "ready">,
  reason: string
): ValidationPlan {
  return {
    validationId,
    changeSetId,
    status,
    checks: [],
    summary: status === "blocked" ? "validation is blocked" : "validation is skipped",
    reason,
  };
}

function compareLexically(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
