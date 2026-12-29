import { normalizeCiDiagnosisSnapshot } from "./github-ci-diagnosis.js";
import { normalizeGitHubPrTarget } from "./github-pr-review.js";
import { compareCiDiagnosis, type RepairChecks } from "./github-repair-verify.js";

interface TaskIdentity {
  readonly sessionId: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly createdAt: string;
}

/** Only the inputs needed to reproduce the comparison belong in workspace state. */
export interface RepairLineage {
  readonly sessionId: string;
  readonly branch: string;
  readonly createdAt: string;
  readonly prUrl: string;
  readonly failingSnapshot: RepairChecks;
  readonly lastCheck?: { readonly snapshot: RepairChecks; readonly verifiedAt: string };
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

function normalizeChecks(value: unknown, prUrl: string): RepairChecks | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { headSha, stale, checks, checksIncomplete } = value as Partial<RepairChecks>;
  if (checksIncomplete !== undefined && checksIncomplete !== true) return undefined;
  // Reuse the diagnosis limits and redaction rules. A dropped or reclassified
  // check could change the verdict, so reject incomplete data on restore.
  const snapshot = normalizeCiDiagnosisSnapshot({ readOnly: true, target: prUrl, headSha, stale, checks, runs: [] });
  if (!snapshot || snapshot.truncated || !checks || snapshot.checks.length !== checks.length
    || snapshot.checks.some((check, index) => check.name !== checks[index]?.name
      || check.workflow !== checks[index]?.workflow || check.state !== checks[index]?.state)) return undefined;
  return {
    headSha: snapshot.headSha, stale: snapshot.stale,
    ...(checksIncomplete ? { checksIncomplete } : {}),
    checks: snapshot.checks.map(({ workflow, name, state }) => ({ workflow, name, state })),
  };
}

export function normalizeRepairLineage(value: unknown, task: TaskIdentity): RepairLineage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { sessionId, branch, createdAt, prUrl, failingSnapshot, lastCheck } = value as Partial<RepairLineage>;
  if (sessionId !== task.sessionId || branch !== task.branch || createdAt !== task.createdAt || !timestamp(createdAt)
    || typeof prUrl !== "string" || normalizeGitHubPrTarget(prUrl)?.url !== prUrl) return undefined;
  const before = normalizeChecks(failingSnapshot, prUrl);
  if (!before || before.stale || before.headSha !== task.baseCommit) return undefined;
  const lineage = { sessionId, branch, createdAt, prUrl, failingSnapshot: before };
  if (lastCheck === undefined) return lineage;
  if (!lastCheck || !timestamp(lastCheck.verifiedAt) || lastCheck.verifiedAt < createdAt) return undefined;
  const after = normalizeChecks(lastCheck.snapshot, prUrl);
  if (!after) return undefined;
  return { ...lineage, lastCheck: { verifiedAt: lastCheck.verifiedAt, snapshot: after } };
}

export function lastRepairVerification(lineage: RepairLineage) {
  return lineage.lastCheck && {
    verifiedAt: lineage.lastCheck.verifiedAt,
    verification: compareCiDiagnosis(lineage.failingSnapshot, lineage.lastCheck.snapshot),
  };
}
