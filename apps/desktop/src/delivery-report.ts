import type { TaskWorkspaceDiff, TaskWorkspaceSummary } from "./task-workspaces.js";
import type { TaskValidationSnapshot } from "./task-validation.js";

const MAX_REPORT_BYTES = 64 * 1024;
const MAX_FILES = 100;
const MAX_CHECKS = 64;
const TOKEN = /\b(?:github_pat|sk|pk|gh[pousr]|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/giu;
const SECRET = /\b((?:api[_-]?key|access[_-]?token|authorization|cookie|password|passphrase|secret|token|private[_-]?key)\s*[:=]\s*)[^\s,;]+/giu;
const BEARER = /\bBearer\s+\S+/giu;

function safeText(value: unknown, limit: number): string {
  return String(value ?? "")
    .replace(/[\x00-\x1f\x7f]/gu, " ")
    .replace(BEARER, "Bearer [redacted]")
    .replace(SECRET, "$1[redacted]")
    .replace(TOKEN, "[redacted-token]")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, limit)
    .replace(/([\\`*_{}\[\]()#+!|>])/gu, "\\$1");
}

function state(value: unknown, states: readonly string[], fallback: string): string {
  return typeof value === "string" && states.includes(value) ? value : fallback;
}

function fileStatus(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  if (["added", "modified", "deleted", "renamed", "copied", "committed"].includes(value)) return value;
  if (value === "??") return "added";
  if (value === "A") return "added";
  if (value === "M") return "modified";
  if (value === "D") return "deleted";
  if (value === "R") return "renamed";
  if (value === "C") return "copied";
  if (!/^[ MADRCU?!]{2}$/u.test(value)) return "unknown";
  if (value.includes("R")) return "renamed";
  if (value.includes("C")) return "copied";
  if (value.includes("D")) return "deleted";
  if (value.includes("A")) return "added";
  return value.includes("M") ? "modified" : "unknown";
}

export interface DeliveryReportRemoteCiVerification {
  readonly verdict: "repaired" | "improved" | "unresolved" | "inconclusive";
  readonly prUrl: string;
  readonly beforeHeadSha: string;
  readonly afterHeadSha: string;
  readonly verifiedAt: string;
}

export interface DeliveryReport {
  readonly sessionId: string;
  readonly readiness: "ready" | "attention" | "blocked" | "running";
  readonly workspace: { readonly state: string; readonly changedFiles: number; readonly ignoredPaths: number; readonly merged: boolean; readonly dirty: boolean };
  readonly files: readonly { readonly path: string; readonly status: string; readonly groups: readonly string[] }[];
  readonly filesTruncated: boolean;
  readonly validation: {
    readonly state: string;
    readonly policy: string;
    readonly baseline?: TaskValidationSnapshot["baseline"];
    readonly checks: readonly { readonly label: string; readonly state: string; readonly reason?: string }[];
  };
  readonly caveats: readonly string[];
  readonly remoteCiVerification?: DeliveryReportRemoteCiVerification;
}

export function buildDeliveryReport(
  sessionId: string,
  workspace: TaskWorkspaceSummary,
  diff?: Pick<TaskWorkspaceDiff, "files" | "truncated" | "filesTruncated">,
  validation?: TaskValidationSnapshot,
  runtime: { readonly active: boolean } = { active: false },
  remoteCiVerification?: DeliveryReportRemoteCiVerification,
): DeliveryReport {
  const baselineOnly = validation?.mode === "baseline";
  const validationState = baselineOnly ? "not-run" : state(validation?.state, ["running", "passed", "failed", "blocked", "skipped"], "not-run");
  const ignoredPaths = Math.max(0, Math.min(100_000, Number(workspace.ignoredPaths) || 0));
  const visibleFiles = (diff?.files ?? []).filter((file) => !file.groups.includes("ignored"));
  const fileTruncated = Boolean(diff?.truncated || diff?.filesTruncated || visibleFiles.length > MAX_FILES);
  const caveats: string[] = [];
  if (!diff) caveats.push("Change details unavailable; file list could not be verified.");
  if (fileTruncated) caveats.push("Change list or diff truncated; report does not prove all changes were reviewed.");
  if (validationState === "not-run") caveats.push("Validation not run in this task session.");
  if (validationState === "skipped") caveats.push("Validation was skipped; no passing result is claimed.");
  if (workspace.dirty) caveats.push("Worktree has uncommitted changes.");
  if (ignoredPaths > 0) caveats.push("Worktree contains Git-ignored local paths; move or remove them before cleanup.");
  if (!workspace.merged) caveats.push("Task branch has not been merged.");
  const readiness = runtime.active || validationState === "running" || workspace.state === "running" ? "running"
    : validationState === "failed" || validationState === "blocked" || workspace.state === "missing" || workspace.state === "cleaned" ? "blocked"
    : validationState !== "passed" || !diff || fileTruncated || workspace.dirty || ignoredPaths > 0 || !workspace.merged ? "attention" : "ready";
  const files = visibleFiles.slice(0, MAX_FILES).map((file) => ({
    path: safeText(file.path, 512),
    status: fileStatus(file.status),
    groups: file.groups.filter((group) => ["committed", "staged", "unstaged", "untracked"].includes(group)).slice(0, 4),
  }));
  const checks = (baselineOnly ? [] : validation?.checks ?? []).slice(0, MAX_CHECKS).map((check) => ({
    label: safeText(check.label, 256),
    state: state(check.state, ["pending", "passed", "failed", "blocked", "skipped"], "unknown"),
    ...(check.reason ? { reason: safeText(check.reason, 384) } : {}),
  }));
  return {
    sessionId: safeText(sessionId, 96), readiness,
    workspace: {
      state: state(workspace.state, ["ready", "dirty", "running", "merged", "cleaned", "missing"], "unknown"),
      changedFiles: Math.max(0, Math.min(100_000, Number(workspace.changedFiles) || 0)),
      ignoredPaths,
      merged: workspace.merged === true,
      dirty: workspace.dirty === true,
    },
    files, filesTruncated: fileTruncated,
    validation: { state: validationState, policy: state(validation?.policy, ["fast", "default", "strict"], "unknown"), checks,
      ...(validation?.baseline ? { baseline: validation.baseline } : {}) },
    caveats,
    ...(remoteCiVerification ? {
      remoteCiVerification: {
        verdict: state(remoteCiVerification.verdict, ["repaired", "improved", "unresolved", "inconclusive"], "inconclusive") as DeliveryReportRemoteCiVerification["verdict"],
        prUrl: safeText(remoteCiVerification.prUrl, 512),
        beforeHeadSha: safeText(remoteCiVerification.beforeHeadSha, 64),
        afterHeadSha: safeText(remoteCiVerification.afterHeadSha, 64),
        verifiedAt: safeText(remoteCiVerification.verifiedAt, 64),
      },
    } : {}),
  };
}

export function renderDeliveryReportMarkdown(report: DeliveryReport): string {
  const verification = report.remoteCiVerification;
  const footer = verification
    ? ["This report reflects local workspace and in-process validation state only; the remote CI verdict above is a snapshot from its recorded time, not a live attestation or deployment status."]
    : ["This report reflects local workspace and in-process validation state only; it does not attest to remote CI or deployment."];
  const lines = [
    "# Task delivery report", "",
    `Session: ${report.sessionId}`,
    `Readiness: ${report.readiness}`,
    "", "## Changes (verified workspace snapshot)",
    `Workspace: ${report.workspace.state}; uncommitted changes: ${report.workspace.changedFiles}; ignored local paths: ${report.workspace.ignoredPaths}; merged: ${report.workspace.merged ? "yes" : "no"}; dirty: ${report.workspace.dirty ? "yes" : "no"}`,
    ...(report.files.length ? report.files.map((file) => `- ${file.path} (${file.status}; ${file.groups.join(", ") || "unknown"})`) : ["- No file details available."]),
    "", "## Validation (actual recorded run)",
    `Result: ${report.validation.state}; policy: ${report.validation.policy}`,
    ...(report.validation.checks.length ? report.validation.checks.map((check) => `- ${check.label}: ${check.state}${check.reason ? ` — ${check.reason}` : ""}`) : ["- No recorded checks."]),
    ...baselineLines(report.validation.baseline),
    ...(verification ? [
      "", "## Remote CI verification (read-only, human-initiated)",
      `Verdict: ${verification.verdict}; PR: ${verification.prUrl}`,
      `Before head: ${verification.beforeHeadSha}; after head: ${verification.afterHeadSha}; verified at: ${verification.verifiedAt}`,
      "- This verdict compares recorded check states at two commits; it does not re-run CI and may be stale.",
    ] : []),
    "", "## Outstanding / delivery gate",
    ...(report.caveats.length ? report.caveats.map((caveat) => `- ${caveat}`) : ["- No known local validation blockers. Remote CI was not checked by this report."]),
    "", ...footer, "",
  ];
  const markdown = lines.join("\n");
  if (Buffer.byteLength(markdown, "utf8") > MAX_REPORT_BYTES) throw new Error("delivery report exceeds size limit");
  return markdown;
}

function baselineLines(summary: TaskValidationSnapshot["baseline"]): string[] {
  if (!summary) return [];
  if (summary.status === "captured") return ["Baseline captured before changes. Post-change validation has not run."];
  const lines = ["", "## Failure comparison"];
  if (summary.status !== "compared") lines.push("Inconclusive comparison. Missing evidence is not a passing result.");
  for (const [label, counts] of [["Checks", summary.checks], ["Test cases", summary.tests]] as const) {
    if (counts) lines.push(`- ${label}: ${counts.added} new, ${counts.fixed} fixed, ${counts.existing} pre-existing, ${counts.unknown} unknown`);
  }
  if (summary.testTotals) {
    const { before, after } = summary.testTotals;
    lines.push(`- Comparable tests: ${before.passed} → ${after.passed} passed, ${before.failed} → ${after.failed} failed`);
  }
  return lines;
}

// Delivery fields have already been escaped for Markdown prose. Within
// inline code those backslashes would be visible parts of the filename.
function draftCode(value: string): string {
  return "`" + value.replace(/\\(.)/gu, "$1")
    .replaceAll("`", "ʼ").replaceAll("@", "＠").replaceAll("<", "‹").replaceAll(">", "›") + "`";
}

/** A local draft deliberately excludes raw check reasons, logs, issue content and session IDs. */
export function renderPullRequestDraft(report: DeliveryReport, issueUrl: string): string {
  const lines = [
    "# Proposed changes for issue #" + issueUrl.split("/").at(-1),
    "", "Related issue: " + issueUrl,
    "", "## Changes",
    ...report.files.map(file => `- ${draftCode(file.path)} (${file.status})`),
    ...(!report.files.length ? ["No changes recorded yet."] : []),
    ...(report.filesTruncated ? ["Partial file list. Review the full diff before sharing."] : []),
    "", "## Verification",
    "Last local task validation: " + report.validation.state,
    ...report.validation.checks.map(check => `- ${draftCode(check.label)} — ${check.state}`),
    ...baselineLines(report.validation.baseline),
    "", "## Review",
    "- [ ] Verify issue acceptance criteria and review the complete diff.",
    "- [ ] Verify the checks on the final commit before merging.",
    "",
  ];
  const markdown = lines.join("\n");
  if (Buffer.byteLength(markdown, "utf8") > MAX_REPORT_BYTES) throw new Error("PR draft exceeds size limit");
  return markdown;
}
