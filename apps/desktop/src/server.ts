import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { opendir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, extname, sep, isAbsolute, relative, resolve as resolvePath } from "node:path";
import {
  ScheduledTaskManager,
  type ScheduleDefinition,
  type ScheduleRunRecord,
} from "./scheduled-tasks.js";

import {
  createEvidenceAuditExport,
  createEvidenceAuditPreview,
  createSecurityAuditErrorRecord,
  createSecurityAuditRecord,
  DEFAULT_EVIDENCE_RETENTION,
  EvidenceAuditLimitError,
  FileMemory,
  projectMemoryFilePath,
  ProjectMemoryStore,
  scanWorkspace,
  SecurityAuditHistoryStore,
  selectEvidenceForAudit,
  validateEvidenceAuditLimits,
  type AppliedChangeSetRecord,
  type EvidenceAuditFilters,
  type EvidenceAuditLimits,
  type EvidencePruneOptions,
  type EvidencePruneResult,
  type EvidenceSummary,
  type MemoryEntry,
  type SecurityScanResult,
  type SessionMetadata,
  type AgentTraceSnapshot,
  type AgentTraceLifecycleKind,
  type AgentTraceLifecycleStatus,
  type ValidationPlan,
  type ValidationRecord,
  type ValidationResult,
  type ValidationStatus,
  type ChangeSetReview,
} from "@dev-agent/agent-core";
import type { ChatUsage } from "@dev-agent/model";
import type { ExecutorMode } from "@dev-agent/executor";

import {
  ChatSession,
  normalizeSessionId,
  type ApprovalPrompt,
  type ApprovalRequester,
  type StreamEvent,
} from "./chat-session.js";
import {
  DesktopRunRegistry,
  type DesktopRunState,
  type DesktopRunSummary,
} from "./run-state.js";
import {
  createDesktopStatus,
  withDesktopManagedRuntime,
  withDesktopStatusSession,
  type DesktopStatusSnapshot,
} from "./status.js";
import {
  createSecurityCenterSnapshot,
  MAX_SECURITY_CENTER_HISTORY,
  MAX_SECURITY_CENTER_RESPONSE_BYTES,
  SECURITY_CENTER_SCHEMA_VERSION,
} from "./security-center.js";
import { resolveDesktopManagedRuntimeStatus } from "./managed-runtime.js";
import type { DesktopManagedRuntimeStatus } from "./managed-runtime.js";
import {
  DesktopTaskWorkspaceManager,
  TaskWorkspaceError,
} from "./task-workspaces.js";
import { TaskPresentationStore, TaskPresentationError, isTaskSessionId, parseTaskPresentationPatch, taskExcerpt, type TaskPresentation } from "./task-presentation.js";
import { modelRoutingRequest, projectMemoryRequest, type RoutingSession } from "./project-intelligence.js";
import { DesktopRuns, isRunEndpoint } from "./desktop-runs.js";
import { IssueWorkflow } from "./issue-workflow.js";
import { loadGitHubIssue, type GitHubIssueResult, type IssuePlanContext } from "./github-issue.js";
import { buildDeliveryReport, renderDeliveryReportMarkdown, renderPullRequestDraft } from "./delivery-report.js";
import { loadGitHubCiDiagnosis, normalizeCiDiagnosisSnapshot, type CiDiagnosisResult, type CiDiagnosisSnapshot } from "./github-ci-diagnosis.js";
import { compareCiDiagnosis } from "./github-repair-verify.js";
import { lastRepairVerification } from "./github-repair-lineage.js";
import { DesktopTaskTerminalManager, TaskTerminalError } from "./task-terminal.js";
import {
  DesktopTaskValidationManager,
  TaskValidationError,
  type TaskValidationMode,
  type TaskValidationPolicy,
  type TaskValidationSession,
} from "./task-validation.js";
import {
  loadProjectCapabilityMetadata,
  loadWorkbenchMetadata,
  normalizeGitHubCapabilitySnapshot,
  normalizeRepositoryCapabilitySnapshot,
  normalizeWorkbenchMetadataSnapshot,
  probeGitHubCapability,
  type GitHubCapabilitySnapshot,
  type RepositoryCapabilitySnapshot,
  type WorkbenchMetadataSnapshot,
} from "./capabilities.js";
import { buildDesktopAutoFixPrompt, DesktopAutoFixLoop, parseDesktopAutoFixAttempts, withDesktopAutoFixDeadline, type DesktopAutoFixTarget } from "./autofix.js";
import { withDesktopDeadline } from "./deadline.js";
import {
  createMcpHealthSnapshot,
  normalizeMcpHealthSnapshot,
  type McpHealthSnapshot,
} from "./mcp-health.js";
import {
  createParallelRunsSnapshot,
  normalizeParallelRunsSnapshot,
  type ParallelRunInput,
} from "./parallel-runs.js";
import {
  createExecutionCenterSnapshot,
  withExecutionHistory,
  MAX_EXECUTION_CENTER_RESPONSE_BYTES,
  type ExecutionCenterInput,
} from "./execution-center.js";
import { ExecutionHistoryStore } from "./execution-history.js";
import {
  loadGitHubPrReview,
  normalizeGitHubPrReviewSnapshot,
  normalizeGitHubPrTarget,
  type GitHubPrReviewInput,
  type GitHubPrReviewResult,
} from "./github-pr-review.js";
import {
  loadGitHubPrList,
  normalizeGitHubPrListSnapshot,
  normalizeGitHubRepoTarget,
  type GitHubPrListInput,
  type GitHubPrListResult,
} from "./github-pr-list.js";

/** The slice of a chat session the server needs; tests inject fakes. */
export interface DesktopChatSession extends Partial<RoutingSession> {
  readonly id?: string;
  /** Metadata-only description of the executor backend; absent on legacy fakes. */
  readonly executorMode?: ExecutorMode;
  /** Returns an allowlisted metadata-only status snapshot for the desktop panel. */
  readonly getStatus?: () => DesktopStatusSnapshot;
  /** Returns the bounded, metadata-only MCP health snapshot for this session. */
  readonly getMcpHealthSnapshot?: () => McpHealthSnapshot;
  /** Pings connected MCP servers with a bounded timeout and returns metadata only. */
  readonly checkMcpHealth?: () => Promise<McpHealthSnapshot>;
  /** Estimates the USD cost of a usage total with the session's current model. */
  estimateCost?(usage: ChatUsage): number | undefined;
  run(
    message: string,
    emit: (event: StreamEvent) => void,
    options?: {
      readonly signal?: AbortSignal;
      readonly requestApproval?: ApprovalRequester;
      readonly runId?: string;
      readonly mode?: "normal" | "plan";
      readonly issue?: IssuePlanContext;
    }
  ): Promise<void>;
  /** Returns the latest failed/blocked validation as an Autofix target. */
  getLatestAutoFixTarget?(): Promise<DesktopAutoFixTarget | undefined>;
  /** Applies the exact reviewed change set produced by a plan-mode run. */
  applyPlannedChangeSet?(
    review: ChangeSetReview,
    prompt: string,
    emit: (event: StreamEvent) => void,
    options?: {
      readonly signal?: AbortSignal;
      readonly runId?: string;
    }
  ): Promise<void>;
  /** Applies a guarded rollback for a change set prepared by this session. */
  rollbackChangeSet?(changeSetId: string): Promise<unknown>;
  /** Removes bounded, metadata-only evidence without touching the workspace. */
  pruneEvidence?(options?: EvidencePruneOptions): Promise<EvidencePruneResult>;
  /** Returns non-executable evidence counts and the effective retention limits. */
  evidenceSummary?(): Promise<EvidenceSummary>;
  /** Returns the bounded, metadata-only lifecycle trace for this session. */
  getTraceSnapshot?(): AgentTraceSnapshot;
  /** Records only allowlisted terminal/preview lifecycle metadata. */
  recordTraceLifecycle?(kind: AgentTraceLifecycleKind, status: AgentTraceLifecycleStatus): void;
  /** Builds a deterministic validation plan for the selected task worktree paths. */
  prepareTaskValidation?(
    changedPaths: readonly string[],
    options?: { readonly validationId?: string },
  ): Promise<ValidationPlan> | ValidationPlan;
  /** Runs a previously prepared task validation plan in this session worktree. */
  runTaskValidation?(
    plan: ValidationPlan,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ValidationResult>;
  /** Reruns trusted validation for an applied change set without changing files. */
  rerunValidation?(
    changeSetId: string,
    options?: { readonly signal?: AbortSignal }
  ): Promise<ValidationResult>;
  /** Creates a bounded metadata-only conversation checkpoint. */
  createCheckpoint?(): Promise<unknown>;
  /** Lists bounded metadata-only conversation checkpoints. */
  listCheckpoints?(): Promise<readonly unknown[]>;
  /** Rewinds validated conversation history only. */
  rewindToCheckpoint?(checkpointId: string): Promise<unknown>;
  close?(): Promise<void>;
}

export interface DesktopServerOptions {
  readonly autofixTimeoutMs?: number;
  /** Maximum time a reviewed plan may remain in the apply phase. */
  readonly planApplyTimeoutMs?: number;
  readonly host?: string;
  readonly port?: number;
  readonly session?: DesktopChatSession;
  /** Repository/workspace root used for task-scoped Git worktrees. */
  readonly workspaceRoot?: string;
  /** Optional managed worktree directory, primarily for isolated tests. */
  readonly worktreeDirectory?: string;
  /** Optional metadata file for managed worktrees, primarily for isolated tests. */
  readonly workspaceStateFile?: string;
  /** Builds a session that is not in memory yet, optionally rooted in a task worktree. */
  readonly createSession?: (sessionId: string, workingDirectory?: string) => DesktopChatSession;
  /** Injects the managed runtime status for tests and custom hosts. */
  readonly managedRuntime?: () => Promise<DesktopManagedRuntimeStatus | undefined>;
  /** Optional metadata-only GitHub capability probe for tests/custom hosts. */
  readonly githubCapability?: (workingDirectory?: string) => Promise<GitHubCapabilitySnapshot>;
  /** Optional bounded project capability projection for tests/custom hosts. */
  readonly projectCapability?: (workingDirectory: string) => Promise<RepositoryCapabilitySnapshot>;
  /** Optional bounded workbench metadata projection for tests/custom hosts. */
  readonly workbenchMetadata?: (workingDirectory: string) => Promise<WorkbenchMetadataSnapshot>;
  /** Optional bounded, read-only GitHub PR review loader for tests/custom hosts. */
  readonly githubPrReview?: (input: GitHubPrReviewInput, workingDirectory?: string) => Promise<GitHubPrReviewResult>;
  /** Opt-in, bounded GitHub Actions diagnosis without remote mutations. */
  readonly githubCiDiagnosis?: (url: string, expectedSha?: string) => Promise<CiDiagnosisResult>;
  /** Read-only issue lookup, using the configured GitHub opt-in by default. */
  readonly githubIssue?: (url: string) => Promise<GitHubIssueResult>;
  /** Opt-in, bounded, read-only open-PR listing with check rollups. */
  readonly githubPrList?: (input: GitHubPrListInput, workingDirectory?: string) => Promise<GitHubPrListResult>;
  /** Overrides the persisted schedule registry location, primarily for tests. */
  readonly scheduledTasksStateFile?: string;
  /** Overrides the persisted execution history location, primarily for tests. */
  readonly executionHistoryStateFile?: string;
  /** Overrides the persisted security scan history location, primarily for tests. */
  readonly securityHistoryStateFile?: string;
  /**
   * Supplies MCP server metadata for the bounded Security Center scan.
   * Defaults to a bounded read of the user-level dev-agent config. The scan
   * only inspects command/args/env shapes read-only; values never persist.
   */
  readonly securityScanMcpServers?: () => readonly unknown[];
  /** Executes scheduled job definitions; defaults to the built-in ci-watch watcher. */
  readonly scheduledJobRunner?: (definition: ScheduleDefinition, trigger: ScheduleRunRecord["trigger"]) =>
    Promise<{ ok: boolean; summary: Record<string, unknown> }>;
  /** Enables the server-scoped capability token for browser-originated mutations. */
  readonly requireCapabilityToken?: boolean;
  /** Optional deterministic capability token for tests or an embedding host. */
  readonly capabilityToken?: string;
}

export interface DesktopSessionSummary {
  readonly presentation?: TaskPresentation;
  readonly suggestedTitle?: string;
  readonly preview?: string;
  readonly sessionId: string;
  readonly entryCount: number;
  readonly createdAt?: string;
  readonly lastActiveAt?: string;
  readonly usage?: ChatUsage;
  readonly evidenceSummary?: EvidenceSummary;
  /** Present when the running session could price `usage`. */
  readonly cost?: number;
  readonly run?: DesktopRunSummary;
}

export interface DesktopHistoryMessage {
  readonly role: string;
  readonly content: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
}

type ApprovalDecision = "allow" | "deny" | "allow-always";
const maxApprovalKeysPerSession = 256;
const maxApprovalKeyBytes = 512;
type EvidenceFilterResult =
  | { readonly filters: EvidenceFilters; readonly limits?: EvidenceAuditLimits }
  | { readonly error: string };
type EvidenceCleanupOptionsResult =
  | { readonly options: EvidencePruneOptions }
  | { readonly error: string };

type JsonObjectParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

type EvidenceFilters = EvidenceAuditFilters;
type EvidenceFilterOptions = {
  readonly includeAuditLimits?: boolean;
  readonly rejectAuditLimits?: boolean;
};
type PendingPlanStatus = "ready" | "applying";
type PendingPlan = {
  readonly sessionId: string;
  readonly prompt: string;
  readonly review: ChangeSetReview;
  status: PendingPlanStatus;
  baselineRequested?: boolean;
  readonly autofix?: DesktopAutoFixLoop;
};

const validationStatuses: readonly ValidationStatus[] = [
  "passed",
  "failed",
  "skipped",
  "blocked",
];

const activeSessionRequestMessage =
  "a chat, validation, cleanup, or rollback request is already running in this session";
const maxSessionIdLength = 96;
const maxChangeSetIdLength = 96;
const maxCheckpointIdLength = 128;
const maxApprovalIdLength = 96;
const maxSessionListEntries = 256;
const maxHistoryResponseBytes = 1024 * 1024;
const maxTraceResponseBytes = 256 * 1024;
const maxRunResponseBytes = 512 * 1024;
const maxCheckpointResponseBytes = 512 * 1024;
const maxExportResponseBytes = 1024 * 1024;
const maxPlanReviewBytes = 256 * 1024;
const maxPlanReviewFiles = 256;
const planApplyTimeoutMessage = "Plan apply timed out";
const planApplyStaleMessage = "Plan review is stale and was discarded";
const maxWorkspaceResponseBytes = 512 * 1024;

const maxJsonBodyBytes = 1024 * 1024;
const maxStaticFileBytes = 1024 * 1024;

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.toLowerCase().split("%", 1)[0] ?? "";
  const mappedIpv4 = normalized.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)?.[1];
  const candidate = mappedIpv4 ?? normalized;
  if (isIP(candidate) === 4) return Number(candidate.split(".")[0]) === 127;
  return isIP(candidate) === 6 && candidate === "::1";
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return false;
    if (url.pathname !== "/" || url.search || url.hash) return false;
    const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (hostname === "localhost") return true;
    if (isIP(hostname) === 4) return Number(hostname.split(".")[0]) === 127;
    return isIP(hostname) === 6 && hostname === "::1";
  } catch {
    return false;
  }
}

function isLoopbackTerminalRequest(req: IncomingMessage): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== "string" || !isLoopbackOrigin(origin)) return false;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    return typeof req.headers.host === "string" && originHost === req.headers.host.toLowerCase();
  } catch {
    return false;
  }
}

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public");

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

export function createDesktopServer(options: DesktopServerOptions = {}): Server {
  const projectRoot = resolvePath(options.workspaceRoot ?? process.cwd());
  const desktopRuns = new DesktopRuns(projectRoot);
  const projectMemory = new ProjectMemoryStore({ filePath: projectMemoryFilePath(projectRoot), projectRoot });
  const defaultSession: DesktopChatSession = options.session ?? new ChatSession({ workingDirectory: projectRoot, projectMemory });
  const defaultSessionId = defaultSession.id ?? "desktop-default";
  let activeSessionId: string | undefined = defaultSessionId;
  const createSession =
    options.createSession ?? ((sessionId: string, workingDirectory?: string) =>
      new ChatSession({ sessionId, workingDirectory: workingDirectory ?? projectRoot, projectRoot, projectMemory }));
  const sessions = new Map<string, DesktopChatSession>([[defaultSessionId, defaultSession]]);
  const maxSessionRegistryEntries = 256;
  const inFlight = new Set<string>();
  const runs = new DesktopRunRegistry();
  const executionHistoryStateFile = options.executionHistoryStateFile
    ?? process.env.DEV_AGENT_EXECUTION_HISTORY_FILE
    ?? (options.session === undefined ? join(homedir(), ".dev-agent", "desktop-execution-history.json") : undefined);
  const executionHistory = new ExecutionHistoryStore({
    ...(executionHistoryStateFile === undefined ? {} : { stateFile: executionHistoryStateFile }),
  });
  const securityHistoryStateFile = options.securityHistoryStateFile
    ?? process.env.DEV_AGENT_SECURITY_HISTORY_FILE
    ?? (options.session === undefined ? join(homedir(), ".dev-agent", "desktop-security-history.json") : undefined);
  const securityHistory = new SecurityAuditHistoryStore({
    ...(securityHistoryStateFile === undefined ? {} : { stateFile: securityHistoryStateFile }),
  });
  const loadSecurityScanMcpServers = options.securityScanMcpServers ?? loadScanMcpMetadata;
  const persistRunHistory = async (run: DesktopRunState): Promise<void> => {
    const record = run.historyRecord();
    if (record) await executionHistory.record(record);
  };
  const taskPresentation = new TaskPresentationStore(sessionsDir());
  // One controller per running session, so a cancel request can abort it the
  // same way a dropped connection does.
  const runControllers = new Map<string, AbortController>();
  const approvals = new Map<string, (decision: ApprovalDecision) => void>();
  const pendingPlans = new Map<string, PendingPlan>();
  const autofixLoops = new Map<string, DesktopAutoFixLoop>();
  const autofixTimeoutMs = options.autofixTimeoutMs === undefined ? 120_000 : options.autofixTimeoutMs;
  if (!Number.isInteger(autofixTimeoutMs) || autofixTimeoutMs < 1 || autofixTimeoutMs > 120_000) {
    throw new Error("Autofix timeout must be an integer from 1 through 120000 ms");
  }
  const planApplyTimeoutMs = options.planApplyTimeoutMs === undefined ? 120_000 : options.planApplyTimeoutMs;
  if (!Number.isInteger(planApplyTimeoutMs) || planApplyTimeoutMs < 1 || planApplyTimeoutMs > 120_000) {
    throw new Error("Plan apply timeout must be an integer from 1 through 120000 ms");
  }
  const taskWorkspaces = new DesktopTaskWorkspaceManager({
    ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
    ...(options.worktreeDirectory === undefined ? {} : { worktreeDirectory: options.worktreeDirectory }),
    ...(options.workspaceStateFile === undefined ? {} : { stateFile: options.workspaceStateFile }),
  });
  const taskValidationManager = new DesktopTaskValidationManager();
  const issueRoot = options.workspaceRoot ?? process.cwd();
  const issues = new IssueWorkflow(issueRoot, taskWorkspaces,
    options.githubIssue ?? ((url) => loadGitHubIssue(url, { workingDirectory: issueRoot })));
  // Built-in scheduled jobs are read-only watchers; the ci-watch runner calls
  // the delivery-loop loaders directly, so the GitHub opt-in gate still applies.
  const scheduledJobRunner = options.scheduledJobRunner ?? (async (definition: ScheduleDefinition) => {
    if (definition.job !== "ci-watch" || !definition.repo) return { ok: false, summary: { code: "unknown-job" } };
    const listResult = await loadGitHubPrList(definition.repo, {});
    if (!listResult.ok) return { ok: false, summary: { code: listResult.code } };
    const failing = listResult.snapshot.prs.filter((pr) => pr.checks.verdict === "failing").slice(0, 3);
    const examined = [];
    for (const pr of failing) {
      const diagnosis = await loadGitHubCiDiagnosis(pr.url, {});
      examined.push({
        number: pr.number,
        title: pr.title.slice(0, 120),
        verdict: pr.checks.verdict,
        ...(diagnosis.ok
          ? { failedChecks: diagnosis.snapshot.checks.filter((check) => check.state === "failed").length, headSha: diagnosis.snapshot.headSha }
          : { code: diagnosis.code }),
      });
    }
    return {
      ok: true,
      summary: {
        repo: definition.repo,
        openPrs: listResult.snapshot.prs.length,
        failingCount: failing.length,
        prs: examined,
        truncated: listResult.snapshot.truncated,
      },
    };
  });
  const scheduledRepositoryKey = createHash("sha256")
    .update(resolvePath(options.workspaceRoot ?? process.cwd()))
    .digest("hex")
    .slice(0, 16);
  const scheduledTasks = new ScheduledTaskManager({
    stateFile: options.scheduledTasksStateFile
      ?? join(homedir(), ".dev-agent", "desktop-schedules", `${scheduledRepositoryKey}.json`),
    runJob: scheduledJobRunner,
  });
  const terminalManager = new DesktopTaskTerminalManager({
    onLifecycle: ({ sessionId, status }) => {
      sessions.get(sessionId)?.recordTraceLifecycle?.("terminal", status);
    },
  });
  const sessionAllowlist = new Map<string, Set<string>>();

  // Session ids can outlive the in-memory ChatSession (for example after a
  // rename or a delete). Keep all ephemeral runtime state aligned with the
  // persisted session lifecycle so a later recovery cannot inherit stale run,
  // approval, or plan metadata from the old id.
  const clearSessionRuntimeState = (sessionId: string): void => {
    autofixLoops.get(sessionId)?.stop();
    autofixLoops.delete(sessionId);
    runs.delete(sessionId);
    sessionAllowlist.delete(sessionId);
    const prefix = `${sessionId}\u0000`;
    for (const key of pendingPlans.keys()) {
      if (key.startsWith(prefix)) {
        pendingPlans.delete(key);
      }
    }
  };

  const moveSessionRuntimeState = (from: string, to: string): void => {
    autofixLoops.get(from)?.stop();
    autofixLoops.delete(from);
    const allowlist = sessionAllowlist.get(from);
    if (allowlist !== undefined) {
      sessionAllowlist.delete(from);
      sessionAllowlist.set(to, allowlist);
    }
    // A completed plan run may leave an applyable review behind. Move that
    // review with the session rather than stranding it under the old id.
    const prefix = `${from}\u0000`;
    for (const [key, pending] of pendingPlans.entries()) {
      if (!key.startsWith(prefix)) continue;
      pendingPlans.delete(key);
      if (pending.autofix !== undefined) continue;
      pendingPlans.set(pendingPlanKey(to, pending.review.changeSetId), {
        ...pending,
        sessionId: to,
      });
    }
    void executionHistory.move(from, to).catch(() => undefined);
    // Renames are only allowed once no run is active; discard the old replay
    // cursor so the new id cannot report a stale run after recovery.
    runs.delete(from);
  };

  const host = options.host ?? process.env.DEV_AGENT_DESKTOP_HOST ?? "127.0.0.1";
  const port = options.port ?? Number(process.env.DEV_AGENT_DESKTOP_PORT ?? 4317);
  // This token is generated per server instance and is only injected into the
  // served Desktop document. Loopback/origin checks remain necessary, but the
  // token prevents an unrelated local process from mutating the workbench by
  // accident or through a forged browser request.
  const capabilityToken = options.requireCapabilityToken === true || options.capabilityToken !== undefined
    ? options.capabilityToken ?? randomBytes(32).toString("base64url")
    : undefined;

  const normalizeSessionIdForRequest = (
    sessionId?: string
  ): string | undefined => {
    if (sessionId === undefined) {
      return activeSessionId ?? defaultSessionId;
    }
    const id = normalizeSessionId(sessionId ?? activeSessionId ?? defaultSessionId);
    return id.length > maxSessionIdLength ? undefined : id;
  };

  const sessionFor = (sessionId?: string): { id: string; session: DesktopChatSession } | undefined => {
    const id = normalizeSessionId(sessionId ?? activeSessionId ?? defaultSessionId);
    const existing = sessions.get(id);
    if (existing) {
      return { id, session: existing };
    }
    if (sessions.size >= maxSessionRegistryEntries) {
      return undefined;
    }
    const created = createSession(id, taskWorkspaces.workingDirectoryForSession(id));
    sessions.set(id, created);
    return { id, session: created };
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);

    if (
      (url.pathname === "/api/terminal"
        || url.pathname.startsWith("/api/terminal/")
        || url.pathname === "/api/task-validation"
        || url.pathname.startsWith("/api/task-validation/"))
      && !isLoopbackTerminalRequest(req)
    ) {
      res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "terminal endpoints are available only to trusted loopback requests" }));
      return;
    }

    if (
      (isRunEndpoint(url.pathname)
        || url.pathname === "/api/project-memory"
        || url.pathname === "/api/model-routing"
        || url.pathname === "/api/monitoring"
        || url.pathname.startsWith("/api/capabilities/")
        || url.pathname === "/api/mcp/health"
        || url.pathname.endsWith("/delivery-report")
        || url.pathname.endsWith("/pr-draft")
        || url.pathname === "/api/github/issue-preview"
        || url.pathname === "/api/github/issue-task"
        || url.pathname === "/api/github/pr-review"
        || url.pathname === "/api/github/ci-diagnosis"
        || url.pathname === "/api/github/ci-repair"
        || url.pathname === "/api/github/pr-list"
        || url.pathname === "/api/github/repair-lineage"
        || url.pathname === "/api/github/repair-verify"
        || url.pathname === "/api/schedules"
        || url.pathname.startsWith("/api/schedules/")
        || url.pathname === "/api/parallel-runs"
        || url.pathname === "/api/security-center"
        || url.pathname === "/api/security-scan")
      && !isLoopbackTerminalRequest(req)
    ) {
      res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "metadata endpoints are available only to trusted loopback requests" }));
      return;
    }

    if (capabilityToken !== undefined && requiresDesktopCapability(url.pathname, req.method) && !hasDesktopCapability(req, capabilityToken)) {
      req.resume();
      res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "desktop capability token is required", code: "desktop-capability-required" }));
      return;
    }

    try {
      if (req.method === "GET" && url.pathname === "/") {
        const index = await resolvePublicFile("index.html");
        if (!index) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        await serveFile(res, index.filePath, index.ext, capabilityToken);
        return;
      }

      if (isRunEndpoint(url.pathname)) {
        let body: Record<string, unknown> | undefined;
        if (req.method === "POST") {
          const raw = await readJsonBody(req, res);
          if (raw === undefined) return;
          const parsed = parseJsonObjectBody<Record<string, unknown>>(raw);
          if (parsed.ok) body = parsed.value;
        }
        const result = await desktopRuns.request(req.method ?? "", url, body);
        res.writeHead(result.status, {
          "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          ...(result.filename ? { "content-disposition": `attachment; filename="${result.filename}"` } : {}),
        });
        res.end(JSON.stringify(result.body));
        return;
      }

      if (url.pathname === "/api/project-memory" || url.pathname === "/api/model-routing") {
        const send = (status: number, body: unknown) => {
          res.writeHead(status, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          res.end(JSON.stringify(body));
        };
        if (req.method !== "GET" && req.method !== "POST") return send(405, { code: "method-not-allowed" });
        let body: Record<string, unknown> | undefined;
        if (req.method === "POST") {
          const raw = await readJsonBody(req, res);
          if (raw === undefined) return;
          const parsed = parseJsonObjectBody<Record<string, unknown>>(raw);
          if (!parsed.ok) return send(400, { code: "invalid-request" });
          body = parsed.value;
        }
        const result = url.pathname === "/api/project-memory"
          ? await projectMemoryRequest(projectMemory, url, body)
          : await modelRoutingRequest(url, body, id => sessionFor(id)?.session, id => inFlight.has(id) || taskValidationManager.hasRunning(id));
        return send(result.status, result.body);
      }

      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", executorMode: defaultSession.executorMode ?? "unknown" }));
        return;
      }

      if (req.method === "POST" && (url.pathname === "/api/github/issue-preview" || url.pathname === "/api/github/issue-task")) {
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
        const result = !parsed.ok ? { status: 400, body: { code: "invalid-request" } }
          : url.pathname === "/api/github/issue-preview" ? await issues.preview(parsed.value)
          : await issues.start(parsed.value, (id) => !!sessionFor(id), () => res.destroyed);
        res.writeHead(result.status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(JSON.stringify(result.body));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/ci-repair") {
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
        const target = parsed.ok && typeof parsed.value.url === "string" ? normalizeGitHubPrTarget(parsed.value.url) : undefined;
        if (!parsed.ok || Object.keys(parsed.value).some((key) => !["url", "expectedSha", "confirm"].includes(key))
          || !target || typeof parsed.value.expectedSha !== "string" || !/^[a-f0-9]{40}$/iu.test(parsed.value.expectedSha)
          || parsed.value.confirm !== true) {
          res.writeHead(400, {
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          res.end(JSON.stringify({ error: "Explicit confirmation and an exact PR head commit are required.", code: "confirmation-required" }));
          return;
        }
        const expectedSha = parsed.value.expectedSha.toLowerCase();
        const diagnose = options.githubCiDiagnosis ?? ((url: string, sha: string) => loadGitHubCiDiagnosis(url, { expectedSha: sha }));
        const verifyRemote = async (): Promise<{ status: "current" | "stale" | "unavailable" | "disabled" | "no-failed-check"; snapshot?: CiDiagnosisSnapshot }> => {
          try {
            const result = await diagnose(target.url, expectedSha);
            if (!result.ok) return { status: result.code === "opt-in-required" ? "disabled" : "unavailable" };
            const snapshot = normalizeCiDiagnosisSnapshot(result.snapshot);
            if (!snapshot || snapshot.target.url !== target.url) return { status: "unavailable" };
            if (snapshot.stale || snapshot.headSha !== expectedSha) return { status: "stale" };
            return { status: snapshot.checks.some((check) => check.state === "failed") || snapshot.runs.length > 0 ? "current" : "no-failed-check", snapshot };
          } catch { return { status: "unavailable" }; }
        };
        const sendRepairError = (code: string, status: number) => {
          res.writeHead(status, {
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          res.end(JSON.stringify({ error: "Isolated CI repair could not be started.", code }));
        };
        const initial = await verifyRemote();
        if (initial.status !== "current") { sendRepairError(initial.status === "disabled" ? "opt-in-required" : initial.status === "unavailable" ? "remote-unavailable" : initial.status === "stale" ? "stale-head" : initial.status, initial.status === "disabled" ? 403 : initial.status === "unavailable" ? 502 : 409); return; }
        try {
          const localHead = await taskWorkspaces.currentCommit();
          if (localHead.toLowerCase() !== expectedSha) { sendRepairError("local-head-mismatch", 409); return; }
        } catch { sendRepairError("local-unavailable", 409); return; }
        if (sessions.size >= maxSessionRegistryEntries) { sendRepairError("workspace-limit", 409); return; }
        let workspace;
        try { workspace = await taskWorkspaces.create(expectedSha); }
        catch (error) {
          if (error instanceof TaskWorkspaceError) { sendRepairError(error.code, error.statusCode); return; }
          sendRepairError("workspace-unavailable", 500); return;
        }
        const final = await verifyRemote();
        if (final.status !== "current") {
          try { await taskWorkspaces.cleanup(workspace.sessionId, false); }
          catch { sendRepairError("workspace-cleanup-failed", 500); return; }
          sendRepairError(final.status === "disabled" ? "opt-in-required" : final.status === "stale" ? "stale-head" : final.status === "unavailable" ? "remote-unavailable" : final.status, final.status === "disabled" ? 403 : final.status === "unavailable" ? 502 : 409);
          return;
        }
        try {
          if (!final.snapshot) throw new TaskWorkspaceError("CI diagnosis unavailable.", 502, "remote-unavailable");
          await taskWorkspaces.saveRepairLineage({
            sessionId: workspace.sessionId, branch: workspace.branch, createdAt: workspace.createdAt,
            prUrl: target.url, failingSnapshot: final.snapshot,
          });
          if (!sessionFor(workspace.sessionId)) throw new TaskWorkspaceError("Session limit reached.", 409, "workspace-limit");
        } catch (error) {
          try { await taskWorkspaces.cleanup(workspace.sessionId, false); }
          catch { sendRepairError("workspace-cleanup-failed", 500); return; }
          if (error instanceof TaskWorkspaceError) { sendRepairError(error.code, error.statusCode); return; }
          sendRepairError("workspace-unavailable", 500); return;
        }
        res.writeHead(201, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end(JSON.stringify({ sessionId: workspace.sessionId, branch: workspace.branch, headSha: expectedSha,
          localValidation: "not-run", remoteCi: "failed-at-confirmed-head", requiresReview: true }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/ci-diagnosis") {
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
        if (!parsed.ok || Object.keys(parsed.value).some((key) => key !== "url" && key !== "expectedSha")
          || typeof parsed.value.url !== "string" || !normalizeGitHubPrTarget(parsed.value.url)
          || (parsed.value.expectedSha !== undefined && (typeof parsed.value.expectedSha !== "string" || !/^[a-f0-9]{40}$/iu.test(parsed.value.expectedSha)))) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "invalid read-only CI diagnosis request", code: "invalid-request" }));
          return;
        }
        let result: CiDiagnosisResult;
        try {
          result = await (options.githubCiDiagnosis ?? ((target, expectedSha) => loadGitHubCiDiagnosis(target, { expectedSha })))(
            parsed.value.url, parsed.value.expectedSha as string | undefined,
          );
        } catch { result = { ok: false, code: "request-failed" }; }
        if (!result.ok) {
          const code = ["opt-in-required", "invalid-target", "cli-unavailable", "request-failed", "response-too-large", "malformed-response"].includes(result.code) ? result.code : "request-failed";
          const status = code === "opt-in-required" ? 403 : code === "invalid-target" ? 400 : code === "response-too-large" ? 413 : 502;
          res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "CI diagnosis unavailable", code }));
          return;
        }
        const snapshot = normalizeCiDiagnosisSnapshot(result.snapshot);
        if (!snapshot || snapshot.target.url !== normalizeGitHubPrTarget(parsed.value.url)?.url) {
          res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "CI diagnosis unavailable", code: "malformed-response" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end(JSON.stringify({ snapshot }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/github/repair-lineage") {
        const ids = url.searchParams.getAll("sessionId");
        const sessionId = ids[0];
        if (ids.length !== 1 || !sessionId || !isTaskSessionId(sessionId)) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "An exact session ID is required.", code: "invalid-session" }));
          return;
        }
        const lineage = await taskWorkspaces.repairLineageFor(sessionId);
        if (!lineage) {
          res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "No CI repair lineage is recorded for this session.", code: "no-lineage" }));
          return;
        }
        const last = lastRepairVerification(lineage);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end(JSON.stringify({
          sessionId,
          prUrl: lineage.prUrl,
          failedSha: lineage.failingSnapshot.headSha,
          branch: lineage.branch,
          createdAt: lineage.createdAt,
          ...(last ? { lastVerification: last.verification, lastVerifiedAt: last.verifiedAt } : {}),
        }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/repair-verify") {
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
        if (!parsed.ok || Object.keys(parsed.value).some((key) => key !== "sessionId")
          || typeof parsed.value.sessionId !== "string") {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "invalid repair verification request", code: "invalid-request" }));
          return;
        }
        const sessionId = parsed.value.sessionId;
        if (!isTaskSessionId(sessionId)) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "An exact session ID is required.", code: "invalid-session" }));
          return;
        }
        const lineage = await taskWorkspaces.repairLineageFor(sessionId);
        if (!lineage) {
          res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "No CI repair lineage is recorded for this session.", code: "no-lineage" }));
          return;
        }
        let result: CiDiagnosisResult;
        try {
          result = await (options.githubCiDiagnosis ?? ((target) => loadGitHubCiDiagnosis(target, {})))(lineage.prUrl);
        } catch { result = { ok: false, code: "request-failed" }; }
        if (!result.ok) {
          const code = ["opt-in-required", "invalid-target", "cli-unavailable", "request-failed", "response-too-large", "malformed-response"].includes(result.code)
            ? result.code : "request-failed";
          const status = code === "opt-in-required" ? 403 : code === "invalid-target" ? 400 : code === "response-too-large" ? 413 : 502;
          res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "Repair verification unavailable", code }));
          return;
        }
        const snapshot = normalizeCiDiagnosisSnapshot(result.snapshot);
        if (!snapshot || snapshot.target.url !== lineage.prUrl) {
          res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "Repair verification unavailable", code: "malformed-response" }));
          return;
        }
        const verification = compareCiDiagnosis(lineage.failingSnapshot, snapshot);
        const verifiedAt = new Date().toISOString();
        try {
          await taskWorkspaces.saveRepairLineage({ ...lineage, lastCheck: { snapshot, verifiedAt } }, lineage);
        } catch (error) {
          sendTaskWorkspaceError(res, error);
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end(JSON.stringify({ sessionId, prUrl: lineage.prUrl, failedSha: lineage.failingSnapshot.headSha, verifiedAt, verification }));
        return;
      }

      if (url.pathname === "/api/schedules" || url.pathname.startsWith("/api/schedules/")) {
        const scheduleIdPattern = /^sched-[a-z0-9]{6,16}-[a-z0-9]{6,16}$/iu;
        const serializeSchedule = (definition: ScheduleDefinition) => ({
          ...definition,
          running: scheduledTasks.isRunning(definition.id),
        });
        const sendScheduleError = (code: string, status: number) => {
          res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "schedule request failed", code }));
        };

        if (req.method === "GET" && url.pathname === "/api/schedules") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          res.end(JSON.stringify({ now: new Date().toISOString(), schedules: scheduledTasks.list().map(serializeSchedule) }));
          return;
        }

        const scheduleSubPath = url.pathname === "/api/schedules" ? undefined : url.pathname.slice("/api/schedules/".length);

        if (req.method === "GET" && scheduleSubPath?.endsWith("/runs")) {
          const rawId = scheduleSubPath.slice(0, -"/runs".length);
          let id: string;
          try { id = decodeURIComponent(rawId); } catch { id = ""; }
          if (!scheduleIdPattern.test(id)) { sendScheduleError("unknown-schedule", 404); return; }
          if (!scheduledTasks.get(id)) { sendScheduleError("unknown-schedule", 404); return; }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          res.end(JSON.stringify({ id, runs: scheduledTasks.history(id) }));
          return;
        }

        if (req.method === "POST" && scheduleSubPath === undefined) {
          const body = await readJsonBody(req, res);
          if (body === undefined) return;
          const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
          if (!parsed.ok) { sendScheduleError("invalid-definition", 400); return; }
          const result = await scheduledTasks.create(parsed.value);
          if (!result.ok) {
            sendScheduleError(result.code, ["invalid-title", "invalid-job", "invalid-repo", "invalid-cadence", "invalid-definition"].includes(result.code) ? 400
              : result.code === "schedule-limit" ? 409 : 500);
            return;
          }
          res.writeHead(201, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          res.end(JSON.stringify({ schedule: serializeSchedule(result.schedule) }));
          return;
        }

        if (req.method === "POST" && scheduleSubPath?.endsWith("/run")) {
          const rawId = scheduleSubPath.slice(0, -"/run".length);
          let id: string;
          try { id = decodeURIComponent(rawId); } catch { id = ""; }
          if (!scheduleIdPattern.test(id)) { sendScheduleError("unknown-schedule", 404); return; }
          const result = await scheduledTasks.runNow(id);
          if (!result.ok) {
            sendScheduleError(result.code, result.code === "unknown-schedule" ? 404 : 409);
            return;
          }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          res.end(JSON.stringify({ id, record: result.record }));
          return;
        }

        if (req.method === "POST" && scheduleSubPath !== undefined) {
          const rawId = scheduleSubPath;
          let id: string;
          try { id = decodeURIComponent(rawId); } catch { id = ""; }
          if (!scheduleIdPattern.test(id)) { sendScheduleError("unknown-schedule", 404); return; }
          const body = await readJsonBody(req, res);
          if (body === undefined) return;
          const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
          if (!parsed.ok) { sendScheduleError("invalid-definition", 400); return; }
          const result = await scheduledTasks.update(id, parsed.value);
          if (!result.ok) {
            sendScheduleError(result.code, ["invalid-title", "invalid-job", "invalid-repo", "invalid-cadence", "invalid-definition"].includes(result.code) ? 400
              : result.code === "unknown-schedule" ? 404 : result.code === "schedule-limit" ? 409 : 500);
            return;
          }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          res.end(JSON.stringify({ schedule: serializeSchedule(result.schedule) }));
          return;
        }

        if (req.method === "DELETE" && scheduleSubPath !== undefined) {
          let id: string;
          try { id = decodeURIComponent(scheduleSubPath); } catch { id = ""; }
          if (!scheduleIdPattern.test(id)) { sendScheduleError("unknown-schedule", 404); return; }
          const removed = await scheduledTasks.remove(id);
          if (!removed) { sendScheduleError("unknown-schedule", 404); return; }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          res.end(JSON.stringify({ removed: true, id }));
          return;
        }
      }

      if (req.method === "POST" && url.pathname === "/api/github/pr-list") {
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
        if (!parsed.ok || Object.keys(parsed.value).some((key) => key !== "url" && key !== "owner" && key !== "repo")) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "invalid read-only PR list request", code: "invalid-request" }));
          return;
        }
        const input: GitHubPrListInput = {
          ...(parsed.value.url === undefined ? {} : { url: parsed.value.url }),
          ...(parsed.value.owner === undefined ? {} : { owner: parsed.value.owner }),
          ...(parsed.value.repo === undefined ? {} : { repo: parsed.value.repo }),
        };
        if (!normalizeGitHubRepoTarget(input)) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "Enter a GitHub repository URL or owner and repo.", code: "invalid-target" }));
          return;
        }
        let result: GitHubPrListResult;
        try {
          result = await (options.githubPrList ?? ((request, directory) =>
            loadGitHubPrList(request, { workingDirectory: directory })))(input);
        } catch { result = { ok: false, code: "request-failed" }; }
        if (!result.ok) {
          const code = ["opt-in-required", "invalid-target", "cli-unavailable", "request-failed", "response-too-large", "malformed-response"].includes(result.code)
            ? result.code : "request-failed";
          const status = code === "opt-in-required" ? 403 : code === "invalid-target" ? 400 : code === "response-too-large" ? 413 : 502;
          res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "GitHub PR list unavailable", code }));
          return;
        }
        const snapshot = normalizeGitHubPrListSnapshot(result.snapshot);
        const requested = normalizeGitHubRepoTarget(input);
        if (!snapshot || !requested || snapshot.repo.owner !== requested.owner || snapshot.repo.repo !== requested.repo) {
          res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "GitHub PR list unavailable", code: "malformed-response" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end(JSON.stringify({ snapshot }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/pr-review") {
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsedResult = parseJsonObjectBody<Record<string, unknown>>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: parsedResult.error, code: "invalid-request" }));
          return;
        }
        const unsupportedFields = Object.keys(parsedResult.value).filter((key) => !["sessionId", "url", "owner", "repo", "number"].includes(key));
        if (unsupportedFields.length > 0) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "GitHub PR review only accepts a PR URL or owner, repo, and number.", code: "invalid-request" }));
          return;
        }
        const sessionId = normalizeSessionIdForRequest(
          typeof parsedResult.value.sessionId === "string" ? parsedResult.value.sessionId : undefined,
        );
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "sessionId is too long", code: "invalid-session" }));
          return;
        }
        const input: GitHubPrReviewInput = {
          ...(parsedResult.value.url === undefined ? {} : { url: parsedResult.value.url }),
          ...(parsedResult.value.owner === undefined ? {} : { owner: parsedResult.value.owner }),
          ...(parsedResult.value.repo === undefined ? {} : { repo: parsedResult.value.repo }),
          ...(parsedResult.value.number === undefined ? {} : { number: parsedResult.value.number }),
        };
        if (!normalizeGitHubPrTarget(input)) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "Enter a GitHub pull request URL or owner, repo, and number.", code: "invalid-target" }));
          return;
        }
        const workingDirectory = taskWorkspaces.workingDirectoryForSession(sessionId) ?? process.cwd();
        const loader = options.githubPrReview ?? ((request: GitHubPrReviewInput, directory?: string) =>
          loadGitHubPrReview(request, { workingDirectory: directory }));
        let result: GitHubPrReviewResult;
        try {
          const loaded: unknown = await loader(input, workingDirectory);
          if (!isRecord(loaded) || typeof loaded.ok !== "boolean") {
            result = { ok: false, state: "malformed", code: "malformed-response" };
          } else if (loaded.ok) {
            result = loaded as GitHubPrReviewResult;
          } else if (isGitHubPrReviewFailureCode(loaded.code)) {
            result = loaded as GitHubPrReviewResult;
          } else {
            result = { ok: false, state: "malformed", code: "malformed-response" };
          }
        } catch {
          result = { ok: false, state: "unavailable", code: "request-failed" };
        }
        if (result.ok) {
          const snapshot = normalizeGitHubPrReviewSnapshot(result.snapshot);
          if (!snapshot) {
            res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" });
            res.end(JSON.stringify({ error: "GitHub returned an invalid pull request response.", code: "malformed-response" }));
            return;
          }
          const serialized = JSON.stringify({ sessionId, snapshot });
          if (Buffer.byteLength(serialized, "utf8") > 768 * 1024) {
            res.writeHead(413, { "content-type": "application/json", "cache-control": "no-store" });
            res.end(JSON.stringify({ error: "GitHub pull request response is too large.", code: "response-too-large" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(serialized);
          return;
        }
        sendGitHubPrReviewError(res, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/capabilities/github") {
        const sessionId = normalizeSessionIdForRequest(url.searchParams.get("sessionId") ?? undefined);
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        const workingDirectory = taskWorkspaces.workingDirectoryForSession(sessionId) ?? process.cwd();
        const probe = options.githubCapability ?? ((directory?: string) => probeGitHubCapability(undefined, directory));
        try {
          const snapshot = normalizeGitHubCapabilitySnapshot(await probe(workingDirectory));
          const serialized = JSON.stringify(snapshot);
          if (Buffer.byteLength(serialized, "utf8") > 16 * 1024) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "capability response is too large" }));
            return;
          }
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(serialized);
        } catch {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "github capability probe failed" }));
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/capabilities/workbench") {
        const sessionId = normalizeSessionIdForRequest(url.searchParams.get("sessionId") ?? undefined);
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        const workingDirectory = taskWorkspaces.workingDirectoryForSession(sessionId) ?? process.cwd();
        const load = options.workbenchMetadata ?? loadWorkbenchMetadata;
        try {
          const snapshot = normalizeWorkbenchMetadataSnapshot(await load(workingDirectory));
          const serialized = JSON.stringify({ sessionId, ...snapshot });
          if (Buffer.byteLength(serialized, "utf8") > 256 * 1024) {
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "workbench metadata is too large" }));
            return;
          }
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(serialized);
        } catch {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "workbench metadata unavailable" }));
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/monitoring") {
        const sessionIds = [...new Set([...sessions.keys(), ...inFlight])].slice(0, maxSessionListEntries);
        const projectLoader = options.projectCapability ?? loadProjectCapabilityMetadata;
        let project: RepositoryCapabilitySnapshot;
        try {
          project = normalizeRepositoryCapabilitySnapshot(await projectLoader(process.cwd()));
        } catch {
          project = { provider: "git", state: "unavailable", reason: "git-unavailable" };
        }
        let github: GitHubCapabilitySnapshot;
        try {
          const probe = options.githubCapability ?? ((directory?: string) => probeGitHubCapability(undefined, directory));
          github = normalizeGitHubCapabilitySnapshot(await probe(process.cwd()));
        } catch {
          github = normalizeGitHubCapabilitySnapshot(undefined);
        }
        const snapshot = {
          readOnly: true as const,
          canApprove: false as const,
          canMutate: false as const,
          pendingApprovalCount: approvals.size,
          activeSessionCount: inFlight.size,
          project,
          capabilities: {
            github: {
              provider: github.provider,
              state: github.state,
              enabled: github.enabled,
              cliAvailable: github.cliAvailable,
              authenticated: github.authenticated,
              mutationAllowed: false as const,
            },
            ci: github.ci,
          },
          sessions: sessionIds.map((sessionId) => ({
            sessionId,
            active: inFlight.has(sessionId) || taskValidationManager.hasRunning(sessionId),
            run: runs.summary(sessionId),
          })),
        };
        const serialized = JSON.stringify(snapshot);
        if (Buffer.byteLength(serialized, "utf8") > maxRunResponseBytes) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "monitoring response is too large" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(serialized);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/mcp/health") {
        const requestedSessionId = url.searchParams.get("sessionId");
        const sessionId = normalizeSessionIdForRequest(requestedSessionId ?? undefined);
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        let session = sessions.get(sessionId);
        const taskWorkingDirectory = taskWorkspaces.workingDirectoryForSession(sessionId);
        if (!session && (existsSync(memoryPathFor(sessionId)) || taskWorkingDirectory !== undefined)) {
          session = sessionFor(sessionId)?.session;
        }
        if (!session) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }

        let snapshot: McpHealthSnapshot;
        try {
          snapshot = normalizeMcpHealthSnapshot(
            session.checkMcpHealth
              ? await session.checkMcpHealth()
              : session.getMcpHealthSnapshot?.() ?? createMcpHealthSnapshot(),
          );
        } catch {
          res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "mcp health check unavailable", code: "mcp-health-unavailable" }));
          return;
        }
        const serialized = JSON.stringify(snapshot);
        if (Buffer.byteLength(serialized, "utf8") > 16 * 1024) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "mcp health response is too large" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(serialized);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/status") {
        const requestedSessionId = url.searchParams.get("sessionId");
        const sessionId = normalizeSessionIdForRequest(requestedSessionId ?? undefined);
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        let session = sessions.get(sessionId);
        const taskWorkingDirectory = taskWorkspaces.workingDirectoryForSession(sessionId);
        if (!session && (existsSync(memoryPathFor(sessionId)) || taskWorkingDirectory !== undefined)) {
          // The session picker also lists persisted sessions that have not been
          // materialized in this process yet. Task workspaces are also
          // persisted session roots even before their first chat is saved.
          session = sessionFor(sessionId)?.session;
        }
        if (!session) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }

        const baseStatus =
          session.getStatus?.() ??
          createDesktopStatus({
            sessionId,
            executorMode: session.executorMode,
          });
        const status = withDesktopStatusSession(baseStatus, sessionId, inFlight.has(sessionId) || taskValidationManager.hasRunning(sessionId));
        const managedRuntime =
          options.managedRuntime === undefined
            ? await resolveDesktopManagedRuntimeStatus()
            : await options.managedRuntime();
        const payload =
          managedRuntime === undefined ? status : withDesktopManagedRuntime(status, managedRuntime);
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify(payload));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/parallel-runs") {
        const summaries = await listSessions([...sessions.keys()]);
        const inputs: ParallelRunInput[] = summaries.map((summary) => {
          const snapshot = runs.snapshot(summary.sessionId);
          return {
            sessionId: summary.sessionId,
            run: runs.summary(summary.sessionId),
            live: snapshot.live,
          };
        });
        const payload = normalizeParallelRunsSnapshot(createParallelRunsSnapshot(inputs));
        const serialized = JSON.stringify(payload);
        if (Buffer.byteLength(serialized, "utf8") > 64 * 1024) {
          res.writeHead(413, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "parallel run response is too large", code: "parallel-runs-too-large" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(serialized);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/execution-center") {
        const summaries = await listSessions([...sessions.keys()]);
        const inputs: ExecutionCenterInput[] = summaries.map((summary) => {
          const run = runs.summary(summary.sessionId);
          const active = inFlight.has(summary.sessionId)
            || taskValidationManager.hasRunning(summary.sessionId)
            || run.active;
          return {
            sessionId: summary.sessionId,
            ...(typeof summary.presentation?.title === "string" ? { title: summary.presentation.title } : {}),
            ...(summary.lastActiveAt === undefined ? {} : { lastActiveAt: summary.lastActiveAt }),
            run: active && !run.active
              ? { ...run, active: true, status: "running" as const }
              : run,
            live: runs.snapshot(summary.sessionId).live,
          };
        });

        const currentSessionId = activeSessionId;
        const currentSession = currentSessionId === undefined
          ? undefined
          : sessions.get(currentSessionId)
            ?? (currentSessionId === defaultSessionId ? defaultSession : undefined);
        let currentStatus: DesktopStatusSnapshot | undefined;
        if (currentSessionId !== undefined && currentSession !== undefined) {
          currentStatus = withDesktopStatusSession(
            currentSession.getStatus?.()
              ?? createDesktopStatus({
                sessionId: currentSessionId,
                executorMode: currentSession.executorMode,
              }),
            currentSessionId,
            inFlight.has(currentSessionId) || taskValidationManager.hasRunning(currentSessionId),
          );
        }
        const rawHistorySessionId = url.searchParams.get("historySessionId");
        const historySessionId = normalizeSessionIdForRequest(rawHistorySessionId ?? currentSessionId);
        if (rawHistorySessionId !== null && historySessionId === undefined) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "historySessionId is too long" }));
          return;
        }
        const knownHistorySession = historySessionId === undefined
          || summaries.some((summary) => summary.sessionId === historySessionId)
          || sessions.has(historySessionId);
        const payload = withExecutionHistory(
          createExecutionCenterSnapshot(inputs, currentSessionId, currentStatus),
          knownHistorySession ? historySessionId : undefined,
          knownHistorySession && historySessionId !== undefined ? executionHistory.list(historySessionId) : [],
        );
        const serialized = JSON.stringify(payload);
        if (Buffer.byteLength(serialized, "utf8") > MAX_EXECUTION_CENTER_RESPONSE_BYTES) {
          res.writeHead(413, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "execution center response is too large", code: "execution-center-too-large" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(serialized);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/security-center") {
        const payload = createSecurityCenterSnapshot({
          history: securityHistory.list().slice(0, MAX_SECURITY_CENTER_HISTORY),
        });
        const serialized = JSON.stringify(payload);
        if (Buffer.byteLength(serialized, "utf8") > MAX_SECURITY_CENTER_RESPONSE_BYTES) {
          res.writeHead(413, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "security center response is too large", code: "security-center-too-large" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(serialized);
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/security-center") {
        const cleared = await securityHistory.clear();
        if (!cleared) {
          res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "security history could not be cleared", code: "security-history-clear-failed" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ schemaVersion: SECURITY_CENTER_SCHEMA_VERSION, cleared: true }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security-scan") {
        const rawBody = await readJsonBody(req, res);
        if (rawBody === undefined) return;
        let sessionId: string | undefined;
        if (rawBody.trim().length > 0) {
          const parsedResult = parseJsonObjectBody<{ sessionId?: unknown }>(rawBody);
          if (!parsedResult.ok) {
            res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
            res.end(JSON.stringify({ error: parsedResult.error }));
            return;
          }
          const rawSessionId = parsedResult.value.sessionId;
          if (rawSessionId !== undefined) {
            if (typeof rawSessionId !== "string") {
              res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
              res.end(JSON.stringify({ error: "sessionId must be a string" }));
              return;
            }
            const normalizedSessionId = normalizeSessionIdForRequest(rawSessionId);
            if (normalizedSessionId === undefined) {
              res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
              res.end(JSON.stringify({ error: "sessionId is too long" }));
              return;
            }
            sessionId = normalizedSessionId;
          }
        }
        const workingDirectory = sessionId === undefined
          ? process.cwd()
          : taskWorkspaces.workingDirectoryForSession(sessionId);
        if (workingDirectory === undefined) {
          res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        const startedAt = new Date().toISOString();
        try {
          const result: SecurityScanResult = await scanWorkspace({
            workingDirectory,
            mcpServers: loadSecurityScanMcpServers(),
          });
          const record = createSecurityAuditRecord(result, { startedAt, finishedAt: new Date().toISOString() });
          await securityHistory.record(record);
          const payload = {
            schemaVersion: SECURITY_CENTER_SCHEMA_VERSION,
            status: result.status,
            filesScanned: result.filesScanned,
            bytesScanned: result.bytesScanned,
            skippedEntries: result.skippedEntries,
            findings: result.findings,
            record,
          };
          const serialized = JSON.stringify(payload);
          if (Buffer.byteLength(serialized, "utf8") > MAX_SECURITY_CENTER_RESPONSE_BYTES) {
            res.writeHead(413, { "content-type": "application/json", "cache-control": "no-store" });
            res.end(JSON.stringify({ error: "security scan response is too large", code: "security-scan-too-large" }));
            return;
          }
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(serialized);
        } catch {
          await securityHistory.record(createSecurityAuditErrorRecord({ startedAt, finishedAt: new Date().toISOString() }));
          res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "security scan failed", code: "security-scan-failed" }));
        }
        return;
      }

      if (req.method === "PATCH" && url.pathname.startsWith("/api/sessions/") && url.pathname.endsWith("/presentation")) {
        if (!isLoopbackTerminalRequest(req)) {
          req.resume();
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "task updates require a trusted local request" }));
          return;
        }
        let sessionId: string;
        try { sessionId = decodeURIComponent(url.pathname.slice("/api/sessions/".length, -"/presentation".length)); }
        catch { sessionId = ""; }
        if (!isTaskSessionId(sessionId)) {
          req.resume();
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid session id" }));
          return;
        }
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        let patch;
        try { patch = parseTaskPresentationPatch(JSON.parse(body)); }
        catch (error) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof TaskPresentationError ? error.message : "invalid JSON" }));
          return;
        }
        const presentation = await taskPresentation.update(sessionId, patch);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ sessionId, presentation }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/sessions") {
        const summaries = await listSessions([...sessions.keys()]);
        const withCost = summaries.map((summary) => {
          const run = runs.summary(summary.sessionId);
          const withRun = { ...summary, run };
          if (!summary.usage) {
            return withRun;
          }
          const session = sessions.get(summary.sessionId);
          const pricing = session ?? (defaultSession.routingSnapshot?.().configured ? undefined : defaultSession);
          const cost = pricing?.estimateCost?.(summary.usage);
          return cost === undefined ? withRun : { ...withRun, cost };
        });
        res.writeHead(200, { "content-type": "application/json" });
        const activeSummary = activeSessionId === undefined
          ? undefined
          : withCost.find((summary) => summary.sessionId === activeSessionId);
        const fallbackActiveSessionId = (activeSummary?.presentation?.archived ? undefined : activeSummary?.sessionId)
          ?? withCost.find((summary) => !summary.presentation?.archived)?.sessionId
          ?? defaultSessionId;
        activeSessionId = fallbackActiveSessionId;
        res.end(
          JSON.stringify({
            activeSessionId: fallbackActiveSessionId,
            sessions: withCost,
          })
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/terminal") {
        const sessionId = normalizeSessionIdForRequest(url.searchParams.get("sessionId") ?? undefined);
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        const session = sessionFor(sessionId);
        if (!session) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "session limit reached", code: "terminal-session-limit" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ sessionId, terminals: terminalManager.list(sessionId) }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/terminal") {
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
        if (!parsed.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsed.error }));
          return;
        }
        const sessionId = normalizeSessionIdForRequest(typeof parsed.value.sessionId === "string" ? parsed.value.sessionId : undefined);
        const command = typeof parsed.value.command === "string" ? parsed.value.command : "";
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid session id" }));
          return;
        }
        if (!sessionFor(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "session limit reached", code: "terminal-session-limit" }));
          return;
        }
        if (taskValidationManager.hasRunning(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage, code: "task-validation-running" }));
          return;
        }
        try {
          const workingDirectory = await taskWorkspaces.terminalWorkingDirectory(sessionId);
          const terminal = terminalManager.start(sessionId, workingDirectory, command);
          res.writeHead(201, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify(terminal));
        } catch (error) {
          sendTerminalError(res, error);
        }
        return;
      }

      if (url.pathname.startsWith("/api/terminal/")) {
        const segments = url.pathname.slice("/api/terminal/".length).split("/");
        if (segments.length < 2 || segments.length > 3) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        let sessionId: string;
        let terminalId: string;
        try {
          sessionId = normalizeSessionId(decodeURIComponent(segments[0] ?? ""));
          terminalId = decodeURIComponent(segments[1] ?? "");
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid terminal path" }));
          return;
        }
        if (sessionId.length > maxSessionIdLength || !/^[0-9a-f-]{36}$/i.test(terminalId)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid terminal path" }));
          return;
        }
        const action = segments[2];
        if (action !== undefined && action !== "input") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        try {
          if (req.method === "GET" && action === undefined) {
            const cursor = url.searchParams.get("after");
            const after = cursor === null || cursor === "" ? 0 : Number(cursor);
            const terminal = terminalManager.get(sessionId, terminalId, after);
            res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
            res.end(JSON.stringify(terminal));
            return;
          }
          if (req.method === "POST" && action === "input") {
            const body = await readJsonBody(req, res);
            if (body === undefined) return;
            const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
            if (!parsed.ok || typeof parsed.value.text !== "string") {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: parsed.ok ? "terminal input must be a string" : parsed.error }));
              return;
            }
            const terminal = terminalManager.writeInput(sessionId, terminalId, parsed.value.text);
            res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
            res.end(JSON.stringify(terminal));
            return;
          }
          if (req.method === "DELETE" && action === undefined) {
            const terminal = terminalManager.stop(sessionId, terminalId);
            res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
            res.end(JSON.stringify(terminal));
            return;
          }
          res.writeHead(405, { "content-type": "application/json", "allow": "GET, POST, DELETE" });
          res.end(JSON.stringify({ error: "method not allowed" }));
        } catch (error) {
          sendTerminalError(res, error);
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/task-validation") {
        const sessionId = normalizeSessionIdForRequest(url.searchParams.get("sessionId") ?? undefined);
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (!taskWorkspaces.isTaskSession(sessionId)) {
          res.writeHead(409, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({
            error: "Task validation requires an isolated task worktree.",
            code: "task-validation-requires-workspace",
          }));
          return;
        }
        const resolved = sessionFor(sessionId);
        if (!resolved) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "session registry limit reached" }));
          return;
        }
        const policy = validationPolicyForSession(resolved.session);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(taskValidationManager.get(sessionId, policy)));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/task-validation") {
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
        if (!parsed.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsed.error }));
          return;
        }
        const baseline = parsed.value.mode === "baseline";
        const unsupportedFields = Object.keys(parsed.value).filter((key) =>
          key !== "sessionId" && key !== "mode" && !(baseline && key === "changeSetId"));
        if (unsupportedFields.length > 0) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "task validation only accepts sessionId and mode" }));
          return;
        }
        const mode = parseTaskValidationMode(parsed.value.mode);
        if (mode === undefined) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "mode must be all, failed or baseline" }));
          return;
        }
        const sessionId = normalizeSessionIdForRequest(
          typeof parsed.value.sessionId === "string" ? parsed.value.sessionId : undefined,
        );
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid session id" }));
          return;
        }
        if (!taskWorkspaces.isTaskSession(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({
            error: "Task validation requires an isolated task worktree.",
            code: "task-validation-requires-workspace",
          }));
          return;
        }
        if (taskWorkspaces.isCleanedSession(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({
            error: "This task worktree was cleaned up; create a new isolated task to continue.",
            code: "workspace-cleaned",
          }));
          return;
        }
        if (inFlight.has(sessionId) || terminalManager.hasRunning(sessionId) || taskValidationManager.hasRunning(sessionId)) {
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage, code: "task-validation-running" }));
          return;
        }
        const resolved = sessionFor(sessionId);
        if (!resolved) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "session registry limit reached" }));
          return;
        }
        const baselineKey = baseline && typeof parsed.value.changeSetId === "string"
          ? pendingPlanKey(sessionId, parsed.value.changeSetId) : undefined;
        const plan = baselineKey && pendingPlans.get(baselineKey);
        if (baseline && (!plan || plan.status !== "ready" || parsed.value.sessionId !== sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "task-baseline-requires-plan", error: "A pending plan is required." }));
          return;
        }
        if (!resolved.session.prepareTaskValidation || !resolved.session.runTaskValidation) {
          res.writeHead(501, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "task validation is unavailable", code: "task-validation-unavailable" }));
          return;
        }
        try {
          const diff = await taskWorkspaces.diff(sessionId);
          const validationFiles = diff.files.filter((file) => !file.groups.includes("ignored"));
          if (diff.filesTruncated) {
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({
              error: "The changed-file list is truncated; refresh the task diff before validating.",
              code: "task-validation-files-truncated",
            }));
            return;
          }
          const directory = await taskWorkspaces.terminalWorkingDirectory(sessionId);
          if (inFlight.has(sessionId) || terminalManager.hasRunning(sessionId)
            || (baselineKey && pendingPlans.get(baselineKey) !== plan)) {
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ code: "task-validation-running", error: "The task state has changed." }));
            return;
          }
          const taskSession = resolved.session as TaskValidationSession;
          if (plan) plan.baselineRequested = true;
          const snapshot = await taskValidationManager.start(
            sessionId,
            taskSession,
            validationFiles.length,
            plan ? reviewPaths(plan.review, directory) : validationFiles.map((file) => file.path),
            validationPolicyForSession(resolved.session),
            mode,
            directory,
          );
          res.writeHead(202, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify(snapshot));
        } catch (error) {
          sendTaskValidationError(res, error);
        }
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/task-validation/")) {
        const rawId = url.pathname.slice("/api/task-validation/".length);
        if (!rawId || rawId.includes("/")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        let sessionId: string;
        try {
          sessionId = normalizeSessionId(decodeURIComponent(rawId));
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid session id" }));
          return;
        }
        if (sessionId.length > maxSessionIdLength) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (!taskWorkspaces.isTaskSession(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({
            error: "Task validation requires an isolated task worktree.",
            code: "task-validation-requires-workspace",
          }));
          return;
        }
        const snapshot = taskValidationManager.cancel(sessionId);
        res.writeHead(202, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(snapshot));
        return;
      }

      const draft = url.pathname.endsWith("/pr-draft");
      if (req.method === "GET" && url.pathname.startsWith("/api/sessions/") && (draft || url.pathname.endsWith("/delivery-report"))) {
        const rawId = url.pathname.slice("/api/sessions/".length, url.pathname.lastIndexOf("/"));
        let sessionId: string;
        try { sessionId = decodeURIComponent(rawId); } catch { sessionId = ""; }
        if (rawId.includes("/") || !isTaskSessionId(sessionId)) {
          res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "invalid task session id" }));
          return;
        }
        const listing = await taskWorkspaces.list(new Set([...inFlight, ...taskValidationManager.runningSessionIds()]));
        const workspace = listing.workspaces.find((item) => item.sessionId === sessionId);
        if (!workspace) {
          res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "unknown task session" }));
          return;
        }
        // An unavailable diff is explicitly recorded as unverified, never as an empty clean tree.
        const diff = await taskWorkspaces.diff(sessionId).catch(() => undefined);
        const lineage = await taskWorkspaces.repairLineageFor(sessionId);
        const last = lineage && lastRepairVerification(lineage);
        const report = buildDeliveryReport(sessionId, workspace, diff, taskValidationManager.get(sessionId), {
          active: inFlight.has(sessionId) || taskValidationManager.hasRunning(sessionId) || terminalManager.hasRunning(sessionId),
        }, lineage && last ? {
          verdict: last.verification.verdict,
          prUrl: lineage.prUrl,
          beforeHeadSha: last.verification.beforeHeadSha,
          afterHeadSha: last.verification.afterHeadSha,
          verifiedAt: last.verifiedAt,
        } : undefined);
        if (draft && (!workspace.issueUrl || !diff)) {
          res.writeHead(409, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ code: "issue-task-required" }));
          return;
        }
        let markdown: string;
        try { markdown = draft ? renderPullRequestDraft(report, workspace.issueUrl!) : renderDeliveryReportMarkdown(report); } catch {
          res.writeHead(413, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "delivery report exceeds size limit" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename="${sessionId}-${draft ? "pr-draft" : "delivery"}.md"`,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        });
        res.end(markdown);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/workspaces") {
        const listing = await taskWorkspaces.list(new Set([...inFlight, ...taskValidationManager.runningSessionIds()]));
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(listing));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/workspaces") {
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
        if (!parsed.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsed.error }));
          return;
        }
        if (sessions.size >= maxSessionRegistryEntries) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "session limit reached", code: "workspace-limit" }));
          return;
        }
        try {
          const workspace = await taskWorkspaces.create();
          const created = sessionFor(workspace.sessionId);
          if (!created) {
            await taskWorkspaces.cleanup(workspace.sessionId, false).catch(() => undefined);
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "session limit reached", code: "workspace-limit" }));
            return;
          }
          res.writeHead(201, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify(workspace));
        } catch (error) {
          sendTaskWorkspaceError(res, error);
        }
        return;
      }

      if (
        req.method === "GET" && url.pathname.startsWith("/api/workspaces/") && url.pathname.endsWith("/diff")
      ) {
        const rawId = url.pathname.slice("/api/workspaces/".length, -"/diff".length);
        let decodedId: string;
        try { decodedId = decodeURIComponent(rawId); } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid session id" }));
          return;
        }
        const sessionId = normalizeSessionIdForRequest(decodedId);
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        try {
          const diff = await taskWorkspaces.diff(sessionId, url.searchParams.has("path") ? url.searchParams.get("path") ?? "" : undefined);
          const serialized = JSON.stringify(diff);
          if (Buffer.byteLength(serialized, "utf8") > maxWorkspaceResponseBytes) {
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "workspace diff is too large" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(serialized);
        } catch (error) {
          sendTaskWorkspaceError(res, error);
        }
        return;
      }

      if (
        req.method === "POST" && url.pathname.startsWith("/api/workspaces/") && url.pathname.endsWith("/merge")
      ) {
        const rawId = url.pathname.slice("/api/workspaces/".length, -"/merge".length);
        let decodedId: string;
        try { decodedId = decodeURIComponent(rawId); } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid session id" }));
          return;
        }
        const sessionId = normalizeSessionIdForRequest(decodedId);
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        try {
          const result = await taskWorkspaces.merge(sessionId, inFlight.has(sessionId) || terminalManager.hasRunning(sessionId) || taskValidationManager.hasRunning(sessionId));
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify(result));
        } catch (error) {
          sendTaskWorkspaceError(res, error);
        }
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/workspaces/")) {
        const rawId = url.pathname.slice("/api/workspaces/".length);
        if (rawId.includes("/")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        let decodedId: string;
        try { decodedId = decodeURIComponent(rawId); } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid session id" }));
          return;
        }
        const sessionId = normalizeSessionIdForRequest(decodedId);
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        try {
          const result = await taskWorkspaces.cleanup(sessionId, inFlight.has(sessionId) || terminalManager.hasRunning(sessionId) || taskValidationManager.hasRunning(sessionId));
          issues.forget(sessionId);
          taskValidationManager.clear(sessionId);
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify(result));
        } catch (error) {
          sendTaskWorkspaceError(res, error);
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/trace/lifecycle")
      ) {
        const suffix = "/trace/lifecycle";
        const rawId = url.pathname.slice("/api/sessions/".length, -suffix.length);
        let sessionId: string;
        try {
          sessionId = normalizeSessionId(decodeURIComponent(rawId));
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid session id" }));
          return;
        }
        if (sessionId.length > maxSessionIdLength || rawId.includes("/")) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid session id" }));
          return;
        }
        const session = sessions.get(sessionId);
        if (!session) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        if (!session.recordTraceLifecycle) {
          res.writeHead(501, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "trace lifecycle is unavailable" }));
          return;
        }
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsed = parseJsonObjectBody<Record<string, unknown>>(body);
        if (!parsed.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsed.error }));
          return;
        }
        const kind = parsed.value.kind;
        const status = parsed.value.status;
        let lifecycle: { readonly kind: AgentTraceLifecycleKind; readonly status: AgentTraceLifecycleStatus } | undefined;
        if (kind === "terminal") {
          if (status === "started" || status === "completed" || status === "failed" || status === "stopped") {
            lifecycle = { kind: "terminal", status };
          }
        } else if (kind === "preview") {
          if (status === "started" || status === "loaded" || status === "failed" || status === "cleared") {
            lifecycle = { kind: "preview", status };
          }
        }
        if (!lifecycle) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid trace lifecycle metadata" }));
          return;
        }
        session.recordTraceLifecycle(lifecycle.kind, lifecycle.status);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/run")
      ) {
        const rawId = url.pathname.slice("/api/sessions/".length, -"/run".length);
        const sessionId = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (!sessions.has(sessionId) && !runs.get(sessionId) && !existsSync(memoryPathFor(sessionId))) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        const after = parseRunCursor(url.searchParams.get("after"));
        if ("error" in after) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: after.error }));
          return;
        }
        const snapshot = runs.snapshot(sessionId, after.value);
        const serialized = JSON.stringify(snapshot);
        if (Buffer.byteLength(serialized, "utf8") > maxRunResponseBytes) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "run response exceeds the 512 KiB limit" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(serialized);
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/trace")
      ) {
        const rawId = url.pathname.slice("/api/sessions/".length, -"/trace".length);
        const sessionId = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        const session = sessions.get(sessionId);
        if (!session) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        if (!session.getTraceSnapshot) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "trace unavailable" }));
          return;
        }
        const trace = session.getTraceSnapshot();
        const serialized = JSON.stringify(trace);
        if (Buffer.byteLength(serialized, "utf8") > maxTraceResponseBytes) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "trace response exceeds the 256 KiB limit" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(serialized);
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/messages")
      ) {
        const rawId = url.pathname.slice("/api/sessions/".length, -"/messages".length);
        const sessionId = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        const filterResult = parseEvidenceFilters(url);
        if ("error" in filterResult) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: filterResult.error }));
          return;
        }
        const history = await readHistory(sessionId, filterResult.filters);
        const serializedHistory = JSON.stringify({ sessionId, ...history });
        if (Buffer.byteLength(serializedHistory, "utf8") > maxHistoryResponseBytes) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "history response exceeds the 1 MiB limit" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(serializedHistory);
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/checkpoints")
      ) {
        const rawId = url.pathname.slice(
          "/api/sessions/".length,
          -"/checkpoints".length
        );
        const sessionId = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        const existingSession = sessions.get(sessionId);
        const memoryFile = memoryPathFor(sessionId);
        if (!existingSession && !existsSync(memoryFile)) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        if (inFlight.has(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage }));
          return;
        }
        try {
          const checkpoints = existingSession?.listCheckpoints
            ? await existingSession.listCheckpoints()
            : await new FileMemory({ filePath: memoryFile }).checkpoints?.() ?? [];
          const payload = { sessionId, checkpoints };
          const serialized = JSON.stringify(payload);
          if (Buffer.byteLength(serialized, "utf8") > maxCheckpointResponseBytes) {
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "checkpoint response is too large" }));
            return;
          }
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(serialized);
        } catch {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "checkpoint list failed" }));
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/checkpoint")
      ) {
        const rawId = url.pathname.slice(
          "/api/sessions/".length,
          -"/checkpoint".length
        );
        const sessionId = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (inFlight.has(sessionId)) {
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage }));
          return;
        }
        if (!sessions.has(sessionId) && !existsSync(memoryPathFor(sessionId))) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        const resolved = sessionFor(sessionId);
        if (!resolved || !resolved.session.createCheckpoint) {
          res.writeHead(501, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "checkpoint creation is unavailable" }));
          return;
        }
        inFlight.add(sessionId);
        try {
          const checkpoint = await resolved.session.createCheckpoint();
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ sessionId, checkpoint }));
        } catch {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "checkpoint creation failed" }));
        } finally {
          inFlight.delete(sessionId);
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/checkpoint/rewind")
      ) {
        const rawId = url.pathname.slice(
          "/api/sessions/".length,
          -"/checkpoint/rewind".length
        );
        const sessionId = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (inFlight.has(sessionId)) {
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage }));
          return;
        }
        const body = await readJsonBody(req, res);
        if (body === undefined) {
          return;
        }
        const parsedResult = parseJsonObjectBody<{ checkpointId?: unknown }>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedResult.error }));
          return;
        }
        const parsed = parsedResult.value;
        const checkpointId =
          typeof parsed.checkpointId === "string" ? parsed.checkpointId.trim() : "";
        if (!checkpointId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "checkpointId is required" }));
          return;
        }
        if (checkpointId.length > maxCheckpointIdLength) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "checkpointId is too long" }));
          return;
        }
        if (!sessions.has(sessionId) && !existsSync(memoryPathFor(sessionId))) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        const resolved = sessionFor(sessionId);
        if (!resolved || !resolved.session.rewindToCheckpoint) {
          res.writeHead(501, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "conversation rewind is unavailable" }));
          return;
        }
        inFlight.add(sessionId);
        try {
          const result = await resolved.session.rewindToCheckpoint(checkpointId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ sessionId, result }));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          res.writeHead(checkpointRewindErrorStatus(message), {
            "content-type": "application/json",
          });
          res.end(JSON.stringify({ error: "conversation rewind failed" }));
        } finally {
          inFlight.delete(sessionId);
        }
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/sessions/")) {
        const rawId = url.pathname.slice("/api/sessions/".length);
        const sessionId = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (inFlight.has(sessionId)) {
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage }));
          return;
        }
        if (taskValidationManager.hasRunning(sessionId)) {
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "stop task validation before deleting this session", code: "task-validation-running" }));
          return;
        }
        if (terminalManager.hasRunning(sessionId)) {
          req.resume();
          const stopped = await terminalManager.stopSession(sessionId);
          if (!stopped) {
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "stop terminal processes before deleting this session", code: "terminal-running" }));
            return;
          }
        }
        sessions.delete(sessionId);
        issues.forget(sessionId);
        taskValidationManager.clear(sessionId);
        clearSessionRuntimeState(sessionId);
        await executionHistory.clear(sessionId).catch(() => false);
        if (activeSessionId === sessionId) {
          activeSessionId = undefined;
        }

        inFlight.add(sessionId);
        try {
          let deleted = false;
          try {
            await rm(memoryPathFor(sessionId));
            deleted = true;
          } catch (error) {
            if (!isNodeError(error) || error.code !== "ENOENT") {
              throw error;
            }
          }

          deleted = (await taskPresentation.remove(sessionId)) || deleted;
          try {
            deleted = (await taskWorkspaces.clearGitHubLinks(sessionId)) || deleted;
          } catch (error) {
            sendTaskWorkspaceError(res, error);
            return;
          }
          if (!deleted) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "unknown session" }));
            return;
          }

          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ sessionId, deleted: true }));
        } finally {
          inFlight.delete(sessionId);
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/rename")
      ) {
        const rawId = url.pathname.slice("/api/sessions/".length, -"/rename".length);
        const from = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!from) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }

        if (inFlight.has(from)) {
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage }));
          return;
        }
        if (taskWorkspaces.isTaskSession(from)) {
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "task session IDs are tied to their Git branch and worktree" }));
          return;
        }
        if (terminalManager.hasRunning(from)) {
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "stop terminal processes before renaming this session", code: "terminal-running" }));
          return;
        }

        inFlight.add(from);
        try {
          const body = await readJsonBody(req, res);
          if (body === undefined) {
            return;
          }
          const parsedResult = parseJsonObjectBody<{ sessionId?: unknown }>(body);
          if (!parsedResult.ok) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: parsedResult.error }));
            return;
          }
          const parsed = parsedResult.value;

          const normalizedTarget =
            typeof parsed.sessionId === "string"
              ? normalizeSessionIdForRequest(parsed.sessionId)
              : "";
          if (normalizedTarget === undefined) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "sessionId is too long" }));
            return;
          }
          const to = normalizedTarget;
          if (!to) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "sessionId is required" }));
            return;
          }

          if (from !== to && inFlight.has(to)) {
            req.resume();
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: activeSessionRequestMessage }));
            return;
          }

          if (taskWorkspaces.isTaskSession(to)) {
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "task session IDs are tied to their Git branch and worktree" }));
            return;
          }
          inFlight.add(to);
          try {
            const source = memoryPathFor(from);
            if (from === to) {
              // Renaming to the same name is idempotent when the session exists,
              // and still a 404 when it does not -- previously this answered
              // `renamed: false` for both, so a caller could not tell them apart.
              if (!existsSync(source)) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "unknown session" }));
                return;
              }
            } else {
              if (!existsSync(source)) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "unknown session" }));
                return;
              }
              if (existsSync(memoryPathFor(to))) {
                res.writeHead(409, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: `session ${to} already exists` }));
                return;
              }
              await rename(source, memoryPathFor(to));
              await taskPresentation.move(from, to);
              // The in-memory session is bound to the old path; drop it so the new
              // id is created fresh against the renamed file. Move any
              // session-scoped ephemeral state before dropping the old id.
              sessions.delete(from);
              moveSessionRuntimeState(from, to);
              if (activeSessionId === from) {
                activeSessionId = to;
              }
              // Materialize the renamed session immediately so queued plan
              // application and other session-scoped mutations can continue
              // without requiring a separate status/chat request first.
              sessionFor(to);
            }

            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ from, to, renamed: from !== to }));
          } finally {
            inFlight.delete(from);
            inFlight.delete(to);
          }
          return;
        } finally {
          inFlight.delete(from);
        }
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/evidence/preview")
      ) {
        const rawId = url.pathname.slice(
          "/api/sessions/".length,
          -"/evidence/preview".length
        );
        const sessionId = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        const filePath = memoryPathFor(sessionId);
        if (!existsSync(filePath)) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }

        const filterResult = parseEvidenceFilters(url, { rejectAuditLimits: true });
        if ("error" in filterResult) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: filterResult.error }));
          return;
        }

        const memory = new FileMemory({ filePath });
        try {
          const validations = await memory.validations();
          const changeSets = await memory.changeSets();
          const evidenceSummary = await memory.evidenceSummary();
          const evidence = selectEvidenceForAudit(
            validations,
            changeSets,
            filterResult.filters
          );
          const preview = createEvidenceAuditPreview(
            sessionId,
            evidence.validations,
            evidence.changeSets,
            evidenceSummary
          );
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(JSON.stringify(preview));
        } catch {
          // Keep persisted evidence errors and paths out of this metadata-only surface.
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "evidence preview failed" }));
        }
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/evidence")
      ) {
        const rawId = url.pathname.slice("/api/sessions/".length, -"/evidence".length);
        const sessionId = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        const filePath = memoryPathFor(sessionId);
        if (!existsSync(filePath)) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }

        const filterResult = parseEvidenceFilters(url, { includeAuditLimits: true });
        if ("error" in filterResult) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: filterResult.error }));
          return;
        }

        const memory = new FileMemory({ filePath });
        try {
          const validations = await memory.validations();
          const changeSets = await memory.changeSets();
          const evidenceSummary = await memory.evidenceSummary();
          const evidence = selectEvidenceForAudit(
            validations,
            changeSets,
            filterResult.filters
          );
          const audit = createEvidenceAuditExport(
            sessionId,
            evidence.validations,
            evidence.changeSets,
            evidenceSummary,
            filterResult.limits === undefined
              ? {}
              : { limits: filterResult.limits }
          );
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(JSON.stringify(audit));
        } catch (error) {
          if (!(error instanceof EvidenceAuditLimitError)) {
            throw error;
          }
          res.writeHead(413, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: "evidence audit limit exceeded",
              code: error.code,
              kind: error.kind,
              limit: error.limit,
              actual: error.actual,
            })
          );
        }
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/export")
      ) {
        const rawId = url.pathname.slice("/api/sessions/".length, -"/export".length);
        const sessionId = normalizeSessionIdForRequest(decodeURIComponent(rawId));
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        const memory = new FileMemory({ filePath: memoryPathFor(sessionId) });
        if (!existsSync(memoryPathFor(sessionId))) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }

        const filterResult = parseEvidenceFilters(url);
        if ("error" in filterResult) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: filterResult.error }));
          return;
        }

        const entries = await memory.entries().catch(() => []);
        const validations = await memory.validations();
        const changeSets = await memory.changeSets();
        const metadata = await memory.getMetadata();
        const evidenceSummary = await memory.evidenceSummary();
        const evidence = filterEvidence(validations, changeSets, filterResult.filters);
        const transcript = renderTranscript(
          sessionId,
          entries,
          metadata,
          evidence.validations,
          evidence.changeSets,
          evidenceSummary
        );
        if (Buffer.byteLength(transcript, "utf8") > maxExportResponseBytes) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "export response exceeds the 1 MiB limit" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename="${sessionId}.md"`,
        });
        res.end(transcript);
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/public/")) {
        const relative = url.pathname.slice("/public/".length);
        const filePath = join(publicDir, relative);
        if (!filePath.startsWith(publicDir)) {
          res.writeHead(400).end("invalid path");
          return;
        }
        const resolved = await resolvePublicFile(relative);
        if (!resolved) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        await serveFile(
          res,
          resolved.filePath,
          resolved.ext,
          relative === "index.html" ? capabilityToken : undefined,
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/autofix") {
        const body = await readJsonBody(req, res);
        if (body === undefined) return;
        const parsedResult = parseJsonObjectBody<{ sessionId?: unknown; maxAttempts?: unknown }>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedResult.error }));
          return;
        }
        let maxAttempts: number;
        try {
          maxAttempts = parseDesktopAutoFixAttempts(parsedResult.value.maxAttempts);
        } catch (error) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: (error as Error).message, code: "autofix-invalid-budget" }));
          return;
        }
        const sessionId = normalizeSessionIdForRequest(
          typeof parsedResult.value.sessionId === "string" ? parsedResult.value.sessionId : undefined,
        );
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (taskWorkspaces.isCleanedSession(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "This task worktree was cleaned up; create a new isolated task to continue.", code: "workspace-cleaned" }));
          return;
        }
        if (inFlight.has(sessionId) || taskValidationManager.hasRunning(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage }));
          return;
        }
        if ([...pendingPlans.values()].some((pending) => pending.sessionId === sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "a plan review is already pending", code: "pending-plan" }));
          return;
        }
        const resolved = sessionFor(sessionId);
        if (!resolved) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "session registry limit reached" }));
          return;
        }
        const { id, session } = resolved;
        if (!session.getLatestAutoFixTarget) {
          res.writeHead(501, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Autofix is unavailable", code: "autofix-unavailable" }));
          return;
        }
        inFlight.add(id);
        const controller = new AbortController();
        runControllers.set(id, controller);
        const run = runs.start(id, randomUUID());
        let loop = autofixLoops.get(id);
        const onDisconnect = (): void => { if (!res.writableEnded) controller.abort(); };
        res.on("close", onDisconnect);
        try {
          let target: DesktopAutoFixTarget | undefined;
          try {
            target = await withDesktopAutoFixDeadline(async () => {
              if (taskWorkspaces.isTaskSession(id)) await taskWorkspaces.terminalWorkingDirectory(id);
              return session.getLatestAutoFixTarget!();
            }, controller, autofixTimeoutMs);
          } catch (error) {
            loop?.stop();
            if (error instanceof TaskWorkspaceError) {
              sendTaskWorkspaceError(res, error);
              return;
            }
            res.writeHead(controller.signal.aborted ? 408 : 500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "Autofix target is unavailable", code: "autofix-unavailable" }));
            return;
          }
          if (!target) {
            loop?.stop();
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "no failed or blocked validation is available for Autofix", code: "autofix-unavailable" }));
            return;
          }
          if (loop === undefined) {
            loop = new DesktopAutoFixLoop(maxAttempts);
            autofixLoops.set(id, loop);
          }
          try {
            if (parsedResult.value.maxAttempts !== undefined && maxAttempts !== loop.maxAttempts) {
              throw new Error("Autofix attempt budget cannot change during a repair loop");
            }
            loop.start(target);
          } catch (error) {
            const message = (error as Error).message;
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: message, code: message.includes("exhausted") ? "autofix-exhausted" : "autofix-stopped" }));
            return;
          }
          await streamChat(
            res,
            session,
            buildDesktopAutoFixPrompt(target, taskValidationManager.get(id)),
            "plan",
            approvals,
            sessionAllowlist,
            pendingPlans,
            id,
            controller,
            run,
            () => persistRunHistory(run),
            { loop, timeoutMs: autofixTimeoutMs },
          );
        } finally {
          res.off("close", onDisconnect);
          if (run.active) run.finish(controller.signal.aborted ? "aborted" : "failed");
          inFlight.delete(id);
          if (runControllers.get(id) === controller) runControllers.delete(id);
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/chat") {
        const body = await readJsonBody(req, res);
        if (body === undefined) {
          return;
        }
        const parsedResult = parseJsonObjectBody<{
          message?: unknown;
          sessionId?: unknown;
          mode?: unknown;
          issuePlanId?: unknown;
          analyzeIssue?: unknown;
        }>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedResult.error }));
          return;
        }
        const parsed = parsedResult.value;

        const message = typeof parsed.message === "string" ? parsed.message.trim() : "";
        if (!message) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "message is required" }));
          return;
        }
        if (
          parsed.mode !== undefined
          && parsed.mode !== "normal"
          && parsed.mode !== "plan"
        ) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "mode must be normal or plan" }));
          return;
        }
        const mode: "normal" | "plan" = parsed.mode === "plan" ? "plan" : "normal";
        if ((parsed.issuePlanId !== undefined || parsed.analyzeIssue !== undefined)
          && (mode !== "plan" || typeof parsed.sessionId !== "string" || typeof parsed.issuePlanId !== "string"
            || (parsed.analyzeIssue !== undefined && typeof parsed.analyzeIssue !== "boolean"))) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "An Issue task requires an isolated plan." }));
          return;
        }

        const sessionId = normalizeSessionIdForRequest(
          typeof parsed.sessionId === "string" ? parsed.sessionId : undefined
        );
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }

        if (taskWorkspaces.isCleanedSession(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "This task worktree was cleaned up; create a new isolated task to continue.", code: "workspace-cleaned" }));
          return;
        }
        if (inFlight.has(sessionId) || taskValidationManager.hasRunning(sessionId)) {
          // Check before creating an unknown session so a rename target cannot
          // be registered while its memory file is still being moved.
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: activeSessionRequestMessage })
          );
          return;
        }
        if ([...pendingPlans.values()].some((pending) => pending.sessionId === sessionId)) {
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "a plan review is already pending", code: "pending-plan" }));
          return;
        }
        const issueInput = typeof parsed.issuePlanId === "string" ? issues.takePlan(parsed.issuePlanId, sessionId) : undefined;
        if (parsed.issuePlanId !== undefined && !issueInput) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Issue plan expired or unavailable.", code: "stale-issue-plan" }));
          return;
        }
        const resolved = sessionFor(sessionId);
        if (!resolved) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "session registry limit reached" }));
          return;
        }
        const { id, session } = resolved;
        if (inFlight.has(id) || taskValidationManager.hasRunning(id)) {
          // A second run would interleave two histories in the same session.
          req.resume();
          res.writeHead(409, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: activeSessionRequestMessage })
          );
          return;
        }

        inFlight.add(id);
        const controller = new AbortController();
        runControllers.set(id, controller);
        const runId = randomUUID();
        try {
          if (issueInput) {
            try { await taskWorkspaces.terminalWorkingDirectory(id); }
            catch (error) { sendTaskWorkspaceError(res, error); return; }
            if (res.destroyed || controller.signal.aborted) return;
          }
          const run = runs.start(id, runId);
          await streamChat(
            res,
            session,
            message,
            mode,
            approvals,
            sessionAllowlist,
            pendingPlans,
            id,
            controller,
            run,
            () => persistRunHistory(run),
            undefined,
            issueInput ? { ...issueInput, analyze: parsed.analyzeIssue === true } : undefined,
          );
        } finally {
          inFlight.delete(id);
          if (runControllers.get(id) === controller) {
            runControllers.delete(id);
          }
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/plans/apply") {
        const body = await readJsonBody(req, res);
        if (body === undefined) {
          return;
        }
        const parsedResult = parseJsonObjectBody<{
          sessionId?: unknown;
          changeSetId?: unknown;
        }>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedResult.error }));
          return;
        }
        const parsed = parsedResult.value;
        const changeSetId =
          typeof parsed.changeSetId === "string" ? parsed.changeSetId.trim() : "";
        if (!changeSetId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "changeSetId is required" }));
          return;
        }
        if (changeSetId.length > maxChangeSetIdLength) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "changeSetId is too long" }));
          return;
        }

        const sessionId = normalizeSessionIdForRequest(
          typeof parsed.sessionId === "string" ? parsed.sessionId : undefined
        );
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (inFlight.has(sessionId) || taskValidationManager.hasRunning(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage }));
          return;
        }

        const key = pendingPlanKey(sessionId, changeSetId);
        const pending = pendingPlans.get(key);
        if (!pending) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "pending plan not found" }));
          return;
        }
        if (pending.status === "applying") {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "plan application is already running" }));
          return;
        }

        const session = sessions.get(sessionId);
        if (!session) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        if (!session.applyPlannedChangeSet) {
          res.writeHead(501, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "plan application is unavailable" }));
          return;
        }

        pending.status = "applying";
        let stalePlanReview = false;
        inFlight.add(sessionId);
        const controller = new AbortController();
        runControllers.set(sessionId, controller);
        const run = runs.start(sessionId, randomUUID());
        const onDisconnect = (): void => { if (!res.writableEnded) controller.abort(); };
        res.on("close", onDisconnect);
        try {
          if (pending.autofix !== undefined) {
            try {
              if (autofixLoops.get(sessionId) !== pending.autofix) throw new Error("Autofix session was restored");
              const target = await withDesktopAutoFixDeadline(
                async () => {
                  if (taskWorkspaces.isTaskSession(sessionId)) await taskWorkspaces.terminalWorkingDirectory(sessionId);
                  return session.getLatestAutoFixTarget?.();
                }, controller, autofixTimeoutMs,
              );
              pending.autofix.apply(target, changeSetId);
            } catch (error) {
              pending.autofix.stop();
              pendingPlans.delete(key);
              if (error instanceof TaskWorkspaceError) {
                sendTaskWorkspaceError(res, error);
                return;
              }
              res.writeHead(409, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "Autofix review is stale or unavailable", code: "autofix-stale" }));
              return;
            }
          }
          if (pending.autofix === undefined && taskWorkspaces.isTaskSession(sessionId)) {
            try {
              await taskWorkspaces.terminalWorkingDirectory(sessionId);
            } catch (error) {
              sendTaskWorkspaceError(res, error);
              return;
            }
          }
          const applyResult = await streamPlanApply(
            res,
            session,
            pending,
            controller,
            run,
            pending.autofix === undefined ? planApplyTimeoutMs : autofixTimeoutMs,
            async (validation) => {
              await persistRunHistory(run).catch(() => undefined);
              if (!validation || controller.signal.aborted || !taskWorkspaces.isTaskSession(sessionId)) return;
              const directory = await taskWorkspaces.terminalWorkingDirectory(sessionId);
              await taskValidationManager.compareApplied(sessionId, validation,
                validationPolicyForSession(session), directory, reviewPaths(pending.review, directory));
            },
          );
          stalePlanReview = applyResult.staleReview;
        } finally {
          res.off("close", onDisconnect);
          if (run.active) run.finish(controller.signal.aborted ? "aborted" : "failed");
          inFlight.delete(sessionId);
          if (runControllers.get(sessionId) === controller) {
            runControllers.delete(sessionId);
          }
          if (stalePlanReview || (controller.signal.reason instanceof Error && controller.signal.reason.message === planApplyTimeoutMessage)) {
            pendingPlans.delete(key);
            if (pending.baselineRequested) taskValidationManager.discardBaseline(sessionId);
          } else if (run.summary().status === "done" || pending.autofix !== undefined) {
            pendingPlans.delete(key);
          } else if (pendingPlans.get(key) === pending) {
            pending.status = "ready";
          }
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/plans/reject") {
        const body = await readJsonBody(req, res);
        if (body === undefined) {
          return;
        }
        const parsedResult = parseJsonObjectBody<{
          sessionId?: unknown;
          changeSetId?: unknown;
        }>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedResult.error }));
          return;
        }
        const parsed = parsedResult.value;
        const changeSetId =
          typeof parsed.changeSetId === "string" ? parsed.changeSetId.trim() : "";
        if (!changeSetId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "changeSetId is required" }));
          return;
        }
        if (changeSetId.length > maxChangeSetIdLength) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "changeSetId is too long" }));
          return;
        }
        const sessionId = normalizeSessionIdForRequest(
          typeof parsed.sessionId === "string" ? parsed.sessionId : undefined
        );
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (inFlight.has(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage }));
          return;
        }
        const key = pendingPlanKey(sessionId, changeSetId);
        const pending = pendingPlans.get(key);
        if (!pending) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "pending plan not found" }));
          return;
        }
        if (pending.status === "applying") {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "plan application is already running" }));
          return;
        }
        pendingPlans.delete(key);
        if (pending.baselineRequested) taskValidationManager.discardBaseline(sessionId);
        pending.autofix?.stop();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, changeSetId, rejected: true }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/chat/cancel") {
        const body = await readJsonBody(req, res);
        if (body === undefined) {
          return;
        }
        const parsedResult = parseJsonObjectBody<{ sessionId?: unknown }>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedResult.error }));
          return;
        }
        const parsed = parsedResult.value;

        const sessionId = normalizeSessionIdForRequest(
          typeof parsed.sessionId === "string" ? parsed.sessionId : undefined
        );
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        const controller = runControllers.get(sessionId);
        if (controller) {
          controller.abort();
          runControllers.delete(sessionId);
        }
        res.writeHead(200, { "content-type": "application/json" });
        // Cancelling an idle session is a no-op, not an error, so the UI can
        // call this idempotently.
        res.end(JSON.stringify({ sessionId, cancelled: controller !== undefined }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/changesets/validate") {
        const body = await readJsonBody(req, res);
        if (body === undefined) {
          return;
        }
        const parsedResult = parseJsonObjectBody<{
          sessionId?: unknown;
          changeSetId?: unknown;
        }>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedResult.error }));
          return;
        }
        const parsed = parsedResult.value;

        const changeSetId =
          typeof parsed.changeSetId === "string" ? parsed.changeSetId.trim() : "";
        if (!changeSetId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "changeSetId is required" }));
          return;
        }
        if (changeSetId.length > maxChangeSetIdLength) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "changeSetId is too long" }));
          return;
        }

        const sessionId = normalizeSessionIdForRequest(
          typeof parsed.sessionId === "string" ? parsed.sessionId : undefined
        );
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (inFlight.has(sessionId) || taskValidationManager.hasRunning(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: activeSessionRequestMessage })
          );
          return;
        }

        const session = sessions.get(sessionId);
        if (!session) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        if (!session.rerunValidation) {
          res.writeHead(501, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "validation rerun is unavailable" }));
          return;
        }

        const controller = new AbortController();
        inFlight.add(sessionId);
        runControllers.set(sessionId, controller);
        try {
          const result = await session.rerunValidation(changeSetId, {
            signal: controller.signal,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ sessionId, ...result }));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          res.writeHead(validationErrorStatus(message), { "content-type": "application/json" });
          res.end(JSON.stringify({ error: message }));
        } finally {
          inFlight.delete(sessionId);
          if (runControllers.get(sessionId) === controller) {
            runControllers.delete(sessionId);
          }
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/changesets/cleanup") {
        const body = await readJsonBody(req, res);
        if (body === undefined) {
          return;
        }
        const parsedResult = parseJsonObjectBody<Record<string, unknown>>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedResult.error }));
          return;
        }
        const parsed = parsedResult.value;
        if (parsed.sessionId !== undefined && typeof parsed.sessionId !== "string") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId must be a string" }));
          return;
        }

        const parsedOptions = parseEvidenceCleanupOptions(parsed);
        if ("error" in parsedOptions) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedOptions.error }));
          return;
        }

        const sessionId = normalizeSessionIdForRequest(
          typeof parsed.sessionId === "string" ? parsed.sessionId : undefined
        );
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (inFlight.has(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage }));
          return;
        }

        const session = sessions.get(sessionId);
        if (!session) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        if (!session.pruneEvidence) {
          res.writeHead(501, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "evidence cleanup is unavailable" }));
          return;
        }

        inFlight.add(sessionId);
        try {
          const result = await session.pruneEvidence(parsedOptions.options);
          const evidenceSummary = await session.evidenceSummary?.();
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              sessionId,
              ...result,
              ...(evidenceSummary === undefined ? {} : { evidenceSummary }),
            })
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: message }));
        } finally {
          inFlight.delete(sessionId);
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/changesets/rollback") {
        const body = await readJsonBody(req, res);
        if (body === undefined) {
          return;
        }
        const parsedResult = parseJsonObjectBody<{
          sessionId?: unknown;
          changeSetId?: unknown;
        }>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedResult.error }));
          return;
        }
        const parsed = parsedResult.value;

        const changeSetId =
          typeof parsed.changeSetId === "string" ? parsed.changeSetId.trim() : "";
        if (!changeSetId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "changeSetId is required" }));
          return;
        }
        if (changeSetId.length > maxChangeSetIdLength) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "changeSetId is too long" }));
          return;
        }

        const sessionId = normalizeSessionIdForRequest(
          typeof parsed.sessionId === "string" ? parsed.sessionId : undefined
        );
        if (!sessionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sessionId is too long" }));
          return;
        }
        if (inFlight.has(sessionId)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: activeSessionRequestMessage }));
          return;
        }

        const session = sessions.get(sessionId);
        if (!session) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown session" }));
          return;
        }
        if (!session.rollbackChangeSet) {
          res.writeHead(501, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "change-set rollback is unavailable" }));
          return;
        }

        inFlight.add(sessionId);
        try {
          const result = await session.rollbackChangeSet(changeSetId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const status = rollbackErrorStatus(message);
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: message }));
        } finally {
          inFlight.delete(sessionId);
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/approval") {
        const body = await readJsonBody(req, res);
        if (body === undefined) {
          return;
        }
        const parsedResult = parseJsonObjectBody<{
          id?: unknown;
          decision?: unknown;
        }>(body);
        if (!parsedResult.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: parsedResult.error }));
          return;
        }
        const parsed = parsedResult.value;

        const id = typeof parsed.id === "string" ? parsed.id : "";
        const decision =
          parsed.decision === "allow" ||
          parsed.decision === "deny" ||
          parsed.decision === "allow-always"
            ? parsed.decision
            : undefined;
        if (!id || !decision) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "id and decision are required" }));
          return;
        }
        if (id.length > maxApprovalIdLength) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "approval id is too long" }));
          return;
        }

        const resolve = approvals.get(id);
        if (!resolve) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown approval request" }));
          return;
        }

        resolve(decision);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, decision }));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    } catch (error) {
      console.error("[desktop] server error: request failed");
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: "request failed" }));
    }
  });

  server.on("error", (error) => {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return;
    console.error("[desktop] server error: request failed");
  });

  // One bounded wall-clock check per minute drives every schedule; unref'd so
  // the timer never keeps the process alive, and cleared when the server closes.
  const scheduleTickTimer = setInterval(() => { void scheduledTasks.tick("schedule"); }, 60_000);
  scheduleTickTimer.unref?.();
  server.once("close", () => { clearInterval(scheduleTickTimer); });
  void scheduledTasks.tick("schedule");

  server.once("close", () => {
    desktopRuns.close();
    taskValidationManager.closeAll();
    terminalManager.closeAll();
    for (const sessionId of sessions.keys()) {
      clearSessionRuntimeState(sessionId);
    }
    void Promise.all(
      [...sessions.values()].map((session) => session.close?.())
    ).catch(() => undefined);
  });

  return server;
}

const desktopCapabilityHeader = "x-dev-agent-capability";
const desktopMutationMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function requiresDesktopCapability(pathname: string, method: string | undefined): boolean {
  if (isRunEndpoint(pathname) || pathname === "/api/project-memory" || pathname === "/api/model-routing") return true;
  if (method === undefined || !desktopMutationMethods.has(method.toUpperCase())) return false;
  return pathname.startsWith("/api/");
}

function hasDesktopCapability(req: IncomingMessage, expected: string): boolean {
  const value = req.headers[desktopCapabilityHeader];
  if (typeof value !== "string" || value.length !== expected.length || value.length > 256) return false;
  try {
    return timingSafeEqual(Buffer.from(value, "utf8"), Buffer.from(expected, "utf8"));
  } catch {
    return false;
  }
}

async function serveFile(
  res: ServerResponse,
  filePath: string,
  ext: string,
  capabilityToken?: string,
): Promise<void> {
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  if (!fileStat.isFile()) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  if (fileStat.size > maxStaticFileBytes) {
    res.writeHead(413, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "static response exceeds the 1 MiB limit" }));
    return;
  }
  let content: Buffer;
  try {
    content = await readFile(filePath);
  } catch {
    // Missing files, directories, and unreadable paths are client errors.
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  if (content.byteLength > maxStaticFileBytes) {
    res.writeHead(413, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "static response exceeds the 1 MiB limit" }));
    return;
  }
  if (ext === ".html") {
    const html = content.toString("utf8").replaceAll("__DEV_AGENT_CAPABILITY_TOKEN__", capabilityToken ?? "");
    content = Buffer.from(html, "utf8");
  }
  res.writeHead(200, {
    "content-type": mimeTypes[ext] ?? "application/octet-stream",
    ...(ext === ".html" ? { "cache-control": "no-store" } : {}),
  });
  res.end(content);
}

async function streamChat(
  res: ServerResponse,
  session: DesktopChatSession,
  message: string,
  mode: "normal" | "plan",
  approvals: Map<string, (decision: ApprovalDecision) => void>,
  sessionAllowlist: Map<string, Set<string>>,
  pendingPlans: Map<string, PendingPlan>,
  sessionId: string,
  controller: AbortController,
  run: DesktopRunState,
  onComplete: () => Promise<void>,
  autofix?: { readonly loop: DesktopAutoFixLoop; readonly timeoutMs: number },
  issue?: IssuePlanContext,
): Promise<void> {
  const onClose = (): void => {
    // `close` also fires after a normal end; only a real disconnect aborts.
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  res.on("close", onClose);

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write(`retry: 3000\n\n`);

  // A client that stops reading (or reads slowly) must not let the server
  // buffer an unbounded amount: emitting 200k token events into a paused socket
  // pushed the heap to ~192 MB. Cap what one stream may write, then stop the run
  // instead of growing further.
  const maxStreamBytes = sseMaxBytes();
  let streamBytes = 0;
  let capped = false;
  let accepting = true;
  const emit = (event: StreamEvent) => {
    if (!accepting || (autofix !== undefined && controller.signal.aborted && event.type !== "error")) return;
    const prepared = prepareStreamEvent(event, {
      mode,
      message,
      pendingPlans,
      sessionId,
      autofix: autofix?.loop,
      missingManifest: issue?.missingManifest,
    });
    if (!prepared) {
      return;
    }
    run.append(prepared);
    if (capped || res.writableEnded || res.destroyed) {
      return;
    }
    const frame = `event: ${prepared.type}\ndata: ${JSON.stringify(prepared.data)}\n\n`;
    streamBytes += Buffer.byteLength(frame, "utf8");
    if (streamBytes > maxStreamBytes) {
      capped = true;
      const notice = `event: error\ndata: ${JSON.stringify({
        message: `stream exceeded ${maxStreamBytes} bytes and was closed`,
      })}\n\n`;
      res.write(notice);
      res.end();
      // Stop the work that is producing the output; otherwise it keeps running
      // (and holding memory) with nowhere to deliver the result.
      controller.abort();
      return;
    }
    res.write(frame);
  };

  try {
    const work = () => session.run(message, emit, {
      signal: controller.signal,
      runId: run.runId,
      mode,
      ...(issue ? { issue } : {}),
      requestApproval: (prompt) => {
        const allowed = sessionAllowlist.get(sessionId);
        if (prompt.key && allowed?.has(prompt.key)) {
          return Promise.resolve("allow");
        }
        return waitForApproval(approvals, emit, prompt, controller.signal).then((decision) => {
          if (decision !== "allow-always") {
            return decision;
          }
          if (prompt.key) {
            const set = sessionAllowlist.get(sessionId) ?? new Set<string>();
            if (
              set.size < maxApprovalKeysPerSession &&
              Buffer.byteLength(prompt.key, "utf8") <= maxApprovalKeyBytes
            ) {
              set.add(prompt.key);
              sessionAllowlist.set(sessionId, set);
            }
          }
          return "allow";
        });
      },
    });
    if (autofix === undefined) await work();
    else await withDesktopAutoFixDeadline(work, controller, autofix.timeoutMs);
    if (run.active) {
      run.finish(controller.signal.aborted ? "aborted" : "done");
    }
  } catch (error) {
    if (autofix !== undefined && controller.signal.aborted) run.finish("aborted");
    emit({
      type: "error",
      data: { message: error instanceof Error ? error.message : String(error) },
    });
    if (run.active || autofix !== undefined) {
      run.finish(controller.signal.aborted ? "aborted" : "failed");
    }
  } finally {
    accepting = false;
    if (autofix !== undefined) {
      const reviews = [...pendingPlans.entries()].filter(([, pending]) => pending.autofix === autofix.loop);
      if (controller.signal.aborted || run.summary().status !== "done" || reviews.length !== 1) {
        autofix.loop.stop();
        for (const [key] of reviews) pendingPlans.delete(key);
      }
    }
    res.off("close", onClose);
  }

  await onComplete().catch(() => undefined);
  if (!res.writableEnded) {
    res.end();
  }
}

async function streamPlanApply(
  res: ServerResponse,
  session: DesktopChatSession,
  pending: PendingPlan,
  controller: AbortController,
  run: DesktopRunState,
  timeoutMs: number,
  onComplete: (validation?: ValidationResult) => Promise<void>,
): Promise<{ readonly staleReview: boolean }> {
  const onClose = (): void => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  res.on("close", onClose);
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write(`retry: 3000\n\n`);

  const maxStreamBytes = sseMaxBytes();
  let streamBytes = 0;
  let capped = false;
  let accepting = true;
  let staleReview = false;
  let appliedValidation: ValidationResult | undefined;
  let validation: { changeSetId: string; status: string } | undefined;
  const emit = (event: StreamEvent) => {
    if (!accepting || (pending.autofix !== undefined && controller.signal.aborted && event.type !== "error") || capped || res.writableEnded || res.destroyed) {
      return;
    }
    if (event.type === "validation" && event.data.sessionId !== undefined && event.data.sessionId !== pending.sessionId) {
      return;
    }
    const prepared = event.type === "error" && isStalePlanApplyError(event.data.message)
      ? (() => {
        staleReview = true;
        return { type: "error" as const, data: { message: planApplyStaleMessage } };
      })()
      : event;
    if (prepared.type === "validation") {
      if (prepared.data.changeSetId !== pending.review.changeSetId) {
        return;
      }
      if (typeof prepared.data.status === "string") {
        validation = { changeSetId: prepared.data.changeSetId, status: prepared.data.status };
        if (Array.isArray(prepared.data.checks) && typeof prepared.data.validationId === "string"
          && validationStatuses.includes(prepared.data.status as ValidationStatus)) {
          appliedValidation = prepared.data as unknown as ValidationResult;
        }
      }
    }
    run.append(prepared);
    const frame = `event: ${prepared.type}\ndata: ${JSON.stringify(prepared.data)}\n\n`;
    streamBytes += Buffer.byteLength(frame, "utf8");
    if (streamBytes > maxStreamBytes) {
      capped = true;
      res.write(`event: error\ndata: ${JSON.stringify({
        message: `stream exceeded ${maxStreamBytes} bytes and was closed`,
      })}\n\n`);
      res.end();
      controller.abort();
      return;
    }
    res.write(frame);
  };

  try {
    const work = async () => session.applyPlannedChangeSet?.(
      pending.review,
      pending.prompt,
      emit,
      { signal: controller.signal, runId: run.runId },
    );
    if (pending.autofix === undefined) {
      await withDesktopDeadline(work, controller, timeoutMs, planApplyTimeoutMessage, { rejectOnAbort: false });
    } else {
      await withDesktopAutoFixDeadline(work, controller, timeoutMs);
    }
    if (run.active) {
      run.finish(controller.signal.aborted ? "aborted" : "done");
    }
  } catch (error) {
    if (controller.signal.aborted) run.finish("aborted");
    const message = error instanceof Error ? error.message : String(error);
    if (isStalePlanApplyError(message)) {
      staleReview = true;
    }
    emit({
      type: "error",
      data: { message: staleReview ? planApplyStaleMessage : message },
    });
    if (run.active || pending.autofix !== undefined) {
      run.finish(controller.signal.aborted ? "aborted" : "failed");
    }
  } finally {
    accepting = false;
    if (pending.autofix !== undefined) {
      if (controller.signal.aborted || run.summary().status !== "done") pending.autofix.stop();
      else pending.autofix.validated(validation);
    }
    res.off("close", onClose);
  }

  await onComplete(!staleReview && run.summary().status === "done" ? appliedValidation : undefined).catch(() => undefined);
  if (!res.writableEnded) {
    res.end();
  }
  return { staleReview };
}

function prepareStreamEvent(
  event: StreamEvent,
  options: {
    readonly mode: "normal" | "plan";
    readonly message: string;
    readonly pendingPlans: Map<string, PendingPlan>;
    readonly sessionId: string;
    readonly autofix?: DesktopAutoFixLoop;
    readonly missingManifest?: boolean;
  },
): StreamEvent | undefined {
  if (event.type === "validation" && event.data.sessionId !== undefined && event.data.sessionId !== options.sessionId) {
    return undefined;
  }
  if (event.type !== "plan-review") {
    return event;
  }
  if (options.mode !== "plan") {
    return undefined;
  }
  const review = normalizePlanReview(event.data.review);
  if (!review) {
    return undefined;
  }
  options.autofix?.review(review.changeSetId);
  options.pendingPlans.set(pendingPlanKey(options.sessionId, review.changeSetId), {
    sessionId: options.sessionId,
    prompt: options.message,
    review,
    status: "ready",
    ...(options.autofix === undefined ? {} : { autofix: options.autofix }),
  });
  // Keep the advisory separate from the review stored for Apply.
  const missingTestManifest = options.missingManifest
    && !review.files.some(file => /(?:^|[/\\])package\.json$/iu.test(file.path) && file.afterExists)
    && review.files.some(file => /(?:^|[/\\])(?:readme|changelog|contributing)(?:\.[^/]+)?$|\.(?:mdx?|rst|txt)$/iu.test(file.path)
      && /^\+(?!\+\+)[^\r\n]*\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/imu.test(file.diff));
  return { type: "plan-review", data: {
    review: missingTestManifest ? { ...review, missingTestManifest: true } : review,
    ...(options.autofix === undefined ? {} : { autofix: { attempt: options.autofix.attempt, maxAttempts: options.autofix.maxAttempts } }),
  } };
}

function approvalTimeoutMs(): number {
  const parsed = Number.parseInt(process.env.DEV_AGENT_APPROVAL_TIMEOUT_MS ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 120_000;
}

/** Bytes one SSE stream may buffer before the server stops the run. */
function sseMaxBytes(): number {
  const parsed = Number.parseInt(process.env.DEV_AGENT_SSE_MAX_BYTES ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 32 * 1024 * 1024;
}

function pendingPlanKey(sessionId: string, changeSetId: string): string {
  return `${sessionId}\u0000${changeSetId}`;
}

function normalizePlanReview(value: unknown): ChangeSetReview | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  const changeSetId =
    typeof candidate.changeSetId === "string" ? candidate.changeSetId.trim() : "";
  const createdAt = typeof candidate.createdAt === "string" ? candidate.createdAt : "";
  const additions = candidate.additions;
  const deletions = candidate.deletions;
  const rawFiles = candidate.files;
  if (
    !changeSetId
    || changeSetId.length > maxChangeSetIdLength
    || !createdAt
    || createdAt.length > 96
    || !Number.isSafeInteger(additions)
    || !Number.isSafeInteger(deletions)
    || (additions as number) < 0
    || (deletions as number) < 0
    || !Array.isArray(rawFiles)
    || rawFiles.length > maxPlanReviewFiles
  ) {
    return undefined;
  }

  const files: ChangeSetReview["files"][number][] = [];
  for (const rawFile of rawFiles) {
    if (!rawFile || typeof rawFile !== "object") return undefined;
    const file = rawFile as Record<string, unknown>;
    const path = typeof file.path === "string" ? file.path : "";
    const kind = file.kind === "directory" ? "directory" : file.kind === "file" ? "file" : undefined;
    const afterHash = typeof file.afterHash === "string" ? file.afterHash : "";
    const diff = typeof file.diff === "string" ? file.diff : "";
    const fileAdditions = file.additions;
    const fileDeletions = file.deletions;
    if (
      !path
      || path.length > 4096
      || !kind
      || !afterHash
      || afterHash.length > 256
      || diff.length > maxPlanReviewBytes
      || !Number.isSafeInteger(fileAdditions)
      || !Number.isSafeInteger(fileDeletions)
      || (fileAdditions as number) < 0
      || (fileDeletions as number) < 0
      || typeof file.beforeExists !== "boolean"
      || typeof file.afterExists !== "boolean"
    ) {
      return undefined;
    }
    files.push({
      path,
      kind,
      ...(typeof file.beforeHash === "string" ? { beforeHash: file.beforeHash.slice(0, 256) } : {}),
      afterHash,
      diff,
      additions: fileAdditions as number,
      deletions: fileDeletions as number,
      beforeExists: file.beforeExists,
      afterExists: file.afterExists,
    });
  }

  const review: ChangeSetReview = {
    changeSetId,
    files,
    additions: additions as number,
    deletions: deletions as number,
    createdAt,
  };
  return Buffer.byteLength(JSON.stringify(review), "utf8") <= maxPlanReviewBytes
    ? review
    : undefined;
}

function isStalePlanApplyError(value: unknown): boolean {
  return typeof value === "string"
    && /preimage conflict|unknown or expired|cannot be applied because it is applied|workspace no longer matches the planned guards/i.test(value);
}

function validationErrorStatus(message: string): 404 | 409 | 500 {
  if (/unknown|expired/i.test(message)) {
    return 404;
  }
  if (/conflict|cannot be used|already in flight|prepared|rolled-back/i.test(message)) {
    return 409;
  }
  return 500;
}

function rollbackErrorStatus(message: string): 404 | 409 | 500 {
  if (/unknown|expired/i.test(message)) {
    return 404;
  }
  if (/conflict|cannot be rolled back|already rolled back/i.test(message)) {
    return 409;
  }
  return 500;
}

function checkpointRewindErrorStatus(message: string): 404 | 409 | 500 {
  if (/unknown checkpoint/i.test(message)) {
    return 404;
  }
  if (
    /belongs to another session|anchor does not match|ahead of current memory/i
      .test(message)
  ) {
    return 409;
  }
  return 500;
}

/** Asks the client for a decision, denying when nothing comes back in time. */
function waitForApproval(
  approvals: Map<string, (decision: ApprovalDecision) => void>,
  emit: (event: StreamEvent) => void,
  prompt: ApprovalPrompt,
  signal?: AbortSignal
): Promise<ApprovalDecision> {
  const id = randomUUID();
  emit({
    type: "approval-request",
    data: {
      id,
      tool: prompt.tool,
      reason: prompt.reason,
      input: prompt.input,
      ...(prompt.review === undefined ? {} : { review: prompt.review }),
    },
  });

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const settle = (decision: ApprovalDecision): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      approvals.delete(id);
      resolve(decision);
    };
    const onAbort = (): void => settle("deny");
    timer = setTimeout(() => settle("deny"), approvalTimeoutMs());
    approvals.set(id, settle);

    // A disconnected client can never answer, so drop the prompt immediately
    // instead of leaving it in the map until the timeout fires.
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function validationPolicyForSession(session: DesktopChatSession): TaskValidationPolicy {
  const policy = session.getStatus?.().validation.policy;
  return policy === "fast" || policy === "default" || policy === "strict" ? policy : "unknown";
}

function reviewPaths(review: ChangeSetReview, directory: string): string[] {
  return review.files.map(({ path }) => isAbsolute(path) ? relative(directory, path) : path);
}

function parseTaskValidationMode(value: unknown): TaskValidationMode | undefined {
  if (value === "baseline") return "baseline";
  if (value === undefined || value === "all") return "all";
  return value === "failed" ? "failed" : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGitHubPrReviewFailureCode(value: unknown): value is Extract<GitHubPrReviewResult, { ok: false }>["code"] {
  return value === "opt-in-required"
    || value === "cli-unavailable"
    || value === "not-authenticated"
    || value === "not-found"
    || value === "malformed-response"
    || value === "response-too-large"
    || value === "request-failed"
    || value === "invalid-target";
}

function sendGitHubPrReviewError(res: ServerResponse, result: Extract<GitHubPrReviewResult, { ok: false }>): void {
  const statusCode = result.code === "invalid-target"
    ? 400
    : result.code === "opt-in-required"
      ? 403
      : result.code === "not-authenticated"
        ? 401
        : result.code === "not-found"
          ? 404
          : result.code === "response-too-large"
            ? 413
            : result.code === "malformed-response"
              ? 502
              : 503;
  const messages: Record<string, string> = {
    "opt-in-required": "GitHub PR review requires explicit opt-in.",
    "cli-unavailable": "GitHub CLI is unavailable.",
    "not-authenticated": "GitHub authentication is required.",
    "not-found": "GitHub pull request was not found.",
    "malformed-response": "GitHub returned an invalid pull request response.",
    "response-too-large": "GitHub pull request response is too large.",
    "request-failed": "GitHub pull request could not be loaded.",
    "invalid-target": "Enter a valid GitHub pull request target.",
  };
  res.writeHead(statusCode, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error: messages[result.code] ?? messages["request-failed"], code: result.code }));
}

function sendTaskValidationError(res: ServerResponse, error: unknown): void {
  const statusCode = error instanceof TaskValidationError ? error.statusCode : 500;
  const message = error instanceof TaskValidationError ? error.message : "Task validation request failed.";
  const code = error instanceof TaskValidationError ? error.code : "task-validation-request-failed";
  res.writeHead(statusCode, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error: message, code }));
}

function sendTaskWorkspaceError(res: ServerResponse, error: unknown): void {
  const statusCode = error instanceof TaskWorkspaceError ? error.statusCode : 500;
  const message = error instanceof TaskWorkspaceError ? error.message : "Task workspace request failed.";
  const code = error instanceof TaskWorkspaceError ? error.code : "workspace-request-failed";
  res.writeHead(statusCode, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error: message, code }));
}

function sendTerminalError(res: ServerResponse, error: unknown): void {
  if (error instanceof TaskWorkspaceError) {
    sendTaskWorkspaceError(res, error);
    return;
  }
  const statusCode = error instanceof TaskTerminalError ? error.statusCode : 500;
  const message = error instanceof TaskTerminalError ? error.message : "Terminal request failed.";
  const code = error instanceof TaskTerminalError ? error.code : "terminal-request-failed";
  res.writeHead(statusCode, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error: message, code }));
}

function readJsonBody(
  req: IncomingMessage,
  res: ServerResponse
): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let overflowed = false;
    req.on("data", (chunk: Buffer) => {
      if (overflowed) {
        return;
      }
      bytes += chunk.length;
      if (bytes > maxJsonBodyBytes) {
        overflowed = true;
        res.writeHead(413, {
          "content-type": "application/json",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(
          JSON.stringify({ error: "request body exceeds the 1 MiB limit" })
        );
        req.destroy();
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (error) => {
      if (!overflowed) {
        reject(error);
      }
    });
    req.on("end", () => {
      if (!overflowed) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
  });
}

function parseJsonObjectBody<T>(body: string): JsonObjectParseResult<T> {
  try {
    const value: unknown = JSON.parse(body);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, error: "request body must be a JSON object" };
    }
    return { ok: true, value: value as T };
  } catch {
    return { ok: false, error: "request body must be valid JSON" };
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

const maxScanMcpMetadataFileBytes = 1024 * 1024;
const maxScanMcpServers = 64;

/**
 * Bounded, fail-closed read of the user-level dev-agent config's MCP server
 * list for the Security Center scan. The array is capped and its entries are
 * passed as opaque metadata: the scanner only inspects command/args/env
 * shapes read-only, and none of the values are persisted.
 */
function loadScanMcpMetadata(): readonly unknown[] {
  let raw: string;
  try {
    const path = join(homedir(), ".dev-agent", "config.json");
    if (statSync(path).size > maxScanMcpMetadataFileBytes) return [];
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const servers = (parsed as Record<string, unknown>).mcpServers;
  if (!Array.isArray(servers)) return [];
  return servers.slice(0, maxScanMcpServers);
}

function emptyEvidenceSummary(): EvidenceSummary {
  return {
    validations: 0,
    changeSets: 0,
    protectedChangeSets: 0,
    rolledBackChangeSets: 0,
    retention: { ...DEFAULT_EVIDENCE_RETENTION },
    protectedChangeSetsReason: "applied change-set guards are retained for validation",
  };
}

/** Renders a session as a Markdown transcript for download. */
function renderTranscript(
  sessionId: string,
  entries: readonly MemoryEntry[],
  metadata: SessionMetadata | undefined,
  validations: readonly ValidationRecord[] = [],
  changeSets: readonly AppliedChangeSetRecord[] = [],
  evidenceSummary: EvidenceSummary = emptyEvidenceSummary()
): string {
  const lines: string[] = [`# Session ${sessionId}`, ""];
  if (metadata) {
    lines.push(
      `- created: ${metadata.createdAt}`,
      `- last active: ${metadata.lastActiveAt}`,
      `- entries: ${metadata.entryCount}`,
      ""
    );
  }

  for (const entry of entries) {
    if (entry.role === "tool") {
      const label = entry.toolName ? `tool (${entry.toolName})` : "tool";
      lines.push(`## ${label}`, "", "```", entry.content, "```", "");
      continue;
    }
    lines.push(`## ${entry.role}`, "", entry.content, "");
  }

  if (validations.length > 0) {
    lines.push(
      "## Validation evidence",
      "",
      "```json",
      JSON.stringify(validations, null, 2),
      "```",
      ""
    );
  }

  if (changeSets.length > 0) {
    lines.push(
      "## Change-set evidence",
      "",
      "```json",
      JSON.stringify(changeSets, null, 2),
      "```",
      ""
    );
  }

  lines.push(
    "## Evidence retention",
    "",
    "```json",
    JSON.stringify(evidenceSummary, null, 2),
    "```",
    ""
  );

  return lines.join("\n");
}

export function sessionsDir(): string {
  return process.env.DEV_AGENT_SESSION_DIR ?? join(homedir(), ".dev-agent", "sessions");
}

type ResolvedPublicFile = {
  readonly filePath: string;
  readonly ext: string;
};

async function resolvePublicFile(
  relative: string
): Promise<ResolvedPublicFile | undefined> {
  const filePath = join(publicDir, relative);
  try {
    const [realFilePath, realPublicDir] = await Promise.all([
      realpath(filePath),
      realpath(publicDir),
    ]);
    if (
      realFilePath !== realPublicDir &&
      !realFilePath.startsWith(realPublicDir + sep)
    ) {
      return undefined;
    }
    return { filePath, ext: extname(filePath) };
  } catch {
    return undefined;
  }
}

export function memoryPathFor(sessionId: string): string {
  return process.env.DEV_AGENT_MEMORY_FILE ?? join(sessionsDir(), `${sessionId}.json`);
}

/** Merges session files on disk with sessions this process already created. */
export async function listSessions(
  knownSessionIds: readonly string[] = []
): Promise<DesktopSessionSummary[]> {
  const summaries = new Map<string, DesktopSessionSummary>();
  for (const sessionId of knownSessionIds.slice(0, maxSessionListEntries)) {
    summaries.set(sessionId, {
      sessionId,
      entryCount: 0,
      evidenceSummary: emptyEvidenceSummary(),
    });
  }

  const candidateLimit = Math.max(0, maxSessionListEntries - summaries.size);
  const files: string[] = [];
  if (candidateLimit > 0) {
    try {
      const directory = await opendir(sessionsDir());
      for await (const entry of directory) {
        if (!entry.name.endsWith(".json")) {
          continue;
        }
        const insertionIndex = files.findIndex((candidate) => candidate > entry.name);
        if (insertionIndex < 0) {
          if (files.length < candidateLimit) {
            files.push(entry.name);
          }
          continue;
        }
        files.splice(insertionIndex, 0, entry.name);
        if (files.length > candidateLimit) {
          files.pop();
        }
      }
    } catch {
      // Missing or changing session directories are treated as empty.
    }
  }

  for (const file of files) {
    const sessionId = file.slice(0, -".json".length);
    const memory = new FileMemory({ filePath: join(sessionsDir(), file) });
    const metadata = await memory.getMetadata();
    const entries = await memory.entries().catch(() => []);
    const conversation = entries.filter((entry) => entry.role === "user" || entry.role === "assistant");
    summaries.set(sessionId, {
      suggestedTitle: taskExcerpt(conversation.find((entry) => entry.role === "user")?.content, 60),
      preview: taskExcerpt(conversation.at(-1)?.content, 140),
      sessionId,
      entryCount: metadata?.entryCount ?? 0,
      createdAt: metadata?.createdAt,
      lastActiveAt: metadata?.lastActiveAt,
      usage: metadata?.usage,
      evidenceSummary: await memory.evidenceSummary().catch(() => undefined),
    });
  }

  const presentation = await new TaskPresentationStore(sessionsDir()).list(maxSessionListEntries).catch(() => new Map<string, TaskPresentation>());
  for (const [sessionId, record] of presentation) {
    const summary = summaries.get(sessionId);
    if (!summary && summaries.size >= maxSessionListEntries) continue;
    summaries.set(sessionId, { sessionId, entryCount: 0, ...summary, presentation: record });
  }

  return [...summaries.values()].sort((left, right) =>
    (right.lastActiveAt ?? "").localeCompare(left.lastActiveAt ?? "")
  );
}

async function readHistory(
  sessionId: string,
  filters: EvidenceFilters = {}
): Promise<{
  messages: DesktopHistoryMessage[];
  validations: ValidationRecord[];
  changeSets: AppliedChangeSetRecord[];
  evidenceSummary: EvidenceSummary;
}> {
  const memory = new FileMemory({ filePath: memoryPathFor(sessionId) });
  try {
    const entries = await memory.entries();
    const validations = await memory.validations();
    const changeSets = await memory.changeSets();
    const evidenceSummary = await memory.evidenceSummary();
    const evidence = filterEvidence(validations, changeSets, filters);
    return {
      messages: entries.map((entry) => ({
        role: entry.role,
        content: entry.content,
        toolName: entry.toolName,
        toolCallId: entry.toolCallId,
      })),
      validations: [...evidence.validations],
      changeSets: [...evidence.changeSets],
      evidenceSummary,
    };
  } catch {
    return {
      messages: [],
      validations: [],
      changeSets: [],
      evidenceSummary: emptyEvidenceSummary(),
    };
  }
}

function parseEvidenceCleanupOptions(
  value: Record<string, unknown>
): EvidenceCleanupOptionsResult {
  const maxValidations = parseOptionalEvidenceLimit(value.maxValidations, "maxValidations");
  if ("error" in maxValidations) {
    return maxValidations;
  }
  const maxChangeSets = parseOptionalEvidenceLimit(value.maxChangeSets, "maxChangeSets");
  if ("error" in maxChangeSets) {
    return maxChangeSets;
  }
  if (value.removeRolledBack !== undefined && typeof value.removeRolledBack !== "boolean") {
    return { error: "removeRolledBack must be a boolean" };
  }
  return {
    options: {
      ...(maxValidations.value === undefined ? {} : { maxValidations: maxValidations.value }),
      ...(maxChangeSets.value === undefined ? {} : { maxChangeSets: maxChangeSets.value }),
      ...(value.removeRolledBack === undefined ? {} : { removeRolledBack: value.removeRolledBack }),
    },
  };
}

function parseOptionalEvidenceLimit(
  value: unknown,
  name: string
): { readonly value?: number } | { readonly error: string } {
  if (value === undefined) {
    return {};
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > 10_000
  ) {
    return { error: `${name} must be a positive integer no greater than 10000` };
  }
  return { value };
}

function parseEvidenceFilters(
  url: URL,
  options: EvidenceFilterOptions = {}
): EvidenceFilterResult {
  const changeSetId = nonEmptyQueryValue(url.searchParams.get("changeSetId"));
  if (changeSetId !== undefined && changeSetId.length > maxChangeSetIdLength) {
    return { error: "changeSetId is too long" };
  }
  const validationId = nonEmptyQueryValue(url.searchParams.get("validationId"));
  if (validationId !== undefined && validationId.length > maxChangeSetIdLength) {
    return { error: "validationId is too long" };
  }
  const rawStatus = nonEmptyQueryValue(url.searchParams.get("status"));
  if (
    rawStatus !== undefined &&
    !validationStatuses.includes(rawStatus as ValidationStatus)
  ) {
    return {
      error: `status must be one of: ${validationStatuses.join(", ")}`,
    };
  }
  if (options.rejectAuditLimits && hasEvidenceAuditLimitQuery(url)) {
    return { error: "audit limit options require /evidence" };
  }
  const limitsResult = options.includeAuditLimits
    ? parseEvidenceAuditLimits(url)
    : {};
  if ("error" in limitsResult) {
    return limitsResult;
  }
  return {
    filters: {
      ...(changeSetId === undefined ? {} : { changeSetId }),
      ...(validationId === undefined ? {} : { validationId }),
      ...(rawStatus === undefined ? {} : { status: rawStatus as ValidationStatus }),
    },
    ...(limitsResult.limits === undefined ? {} : { limits: limitsResult.limits }),
  };
}

function hasEvidenceAuditLimitQuery(url: URL): boolean {
  return ["maxValidations", "maxChangeSets", "maxFiles", "maxBytes"].some((query) =>
    url.searchParams.has(query)
  );
}

function parseEvidenceAuditLimits(
  url: URL
): { readonly limits?: EvidenceAuditLimits } | { readonly error: string } {
  const specs: readonly { readonly query: string; readonly key: keyof EvidenceAuditLimits }[] = [
    { query: "maxValidations", key: "maxValidations" },
    { query: "maxChangeSets", key: "maxChangeSets" },
    { query: "maxFiles", key: "maxFiles" },
    { query: "maxBytes", key: "maxBytes" },
  ];
  const values: Partial<Record<keyof EvidenceAuditLimits, number>> = {};
  for (const { query, key } of specs) {
    const raw = url.searchParams.get(query);
    if (raw === null) {
      continue;
    }
    const normalized = raw.trim();
    const value = Number(normalized);
    if (!normalized || !Number.isSafeInteger(value) || value <= 0) {
      return { error: `${query} must be a positive integer` };
    }
    values[key] = value;
  }

  const limits: EvidenceAuditLimits = {
    ...(values.maxValidations === undefined ? {} : { maxValidations: values.maxValidations }),
    ...(values.maxChangeSets === undefined ? {} : { maxChangeSets: values.maxChangeSets }),
    ...(values.maxFiles === undefined ? {} : { maxFiles: values.maxFiles }),
    ...(values.maxBytes === undefined ? {} : { maxBytes: values.maxBytes }),
  };
  try {
    validateEvidenceAuditLimits(limits);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  return Object.keys(limits).length === 0 ? {} : { limits };
}

function nonEmptyQueryValue(value: string | null): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function parseRunCursor(
  value: string | null,
): { readonly value: number } | { readonly error: string } {
  if (value === null || value.trim() === "") {
    return { value: 0 };
  }
  const normalized = value.trim();
  const cursor = Number(normalized);
  if (!/^\d+$/.test(normalized) || !Number.isSafeInteger(cursor) || cursor < 0) {
    return { error: "after must be a non-negative integer" };
  }
  return { value: cursor };
}

function filterEvidence(
  validations: readonly ValidationRecord[],
  changeSets: readonly AppliedChangeSetRecord[],
  filters: EvidenceFilters
): { validations: ValidationRecord[]; changeSets: AppliedChangeSetRecord[] } {
  return selectEvidenceForAudit(validations, changeSets, filters);
}

export function startServer(options: DesktopServerOptions = {}): Promise<Server> {
  const server = createDesktopServer(options);
  const host = options.host ?? process.env.DEV_AGENT_DESKTOP_HOST ?? "127.0.0.1";
  const port = options.port ?? Number(process.env.DEV_AGENT_DESKTOP_PORT ?? 4317);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error" as never, reject as never);
      resolve(server);
    });
  });
}
