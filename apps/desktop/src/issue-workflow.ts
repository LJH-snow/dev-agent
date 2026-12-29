import { randomUUID } from "node:crypto";
import {
  buildGitHubIssuePrompt, matchesGitHubIssueOrigin, normalizeGitHubIssueSnapshot, normalizeGitHubIssueTarget,
  resolveIssueFileHints, type GitHubIssueResult, type GitHubIssueTarget, type IssuePlanContext,
} from "./github-issue.js";
import { TaskWorkspaceError, type DesktopTaskWorkspaceManager } from "./task-workspaces.js";

type PlanInput = Omit<IssuePlanContext, "analyze">;

interface Preview {
  readonly target: GitHubIssueTarget;
  readonly headSha: string;
  readonly revision: string;
  readonly expiresAt: number;
}

const failure = (status: number, code: string) => ({ status, body: { code, error: "Issue workflow unavailable." } });

/** A preview authorizes at most one local task, never a write to the repository or GitHub. */
export class IssueWorkflow {
  private readonly previews = new Map<string, Preview>();
  private readonly plans = new Map<string, { sessionId: string; input: PlanInput }>();
  private readonly creating = new Set<string>();

  forget(sessionId: string): void {
    this.creating.delete(sessionId);
    for (const [id, plan] of this.plans) {
      if (plan.sessionId === sessionId) this.plans.delete(id);
    }
  }

  takePlan(id: string, sessionId: string): PlanInput | undefined {
    const plan = this.plans.get(id);
    if (!plan || plan.sessionId !== sessionId) return undefined;
    this.plans.delete(id);
    return plan.input;
  }

  constructor(
    private readonly root: string,
    private readonly workspaces: DesktopTaskWorkspaceManager,
    private readonly load: (url: string) => Promise<GitHubIssueResult>,
  ) {}

  private async read(target: GitHubIssueTarget) {
    if (!await matchesGitHubIssueOrigin(this.root, target)) return failure(409, "origin-mismatch");
    try {
      const result = await this.load(target.url);
      if (!result.ok) {
        const code = result.code;
        if (code === "opt-in-required") return failure(403, code);
        if (code === "issue-closed" || code === "not-issue") return failure(409, code);
        return failure(502, code === "cli-unavailable" || code === "response-too-large" ? code : "remote-unavailable");
      }
      const snapshot = normalizeGitHubIssueSnapshot(result.snapshot);
      if (!snapshot || snapshot.target.url !== target.url) return failure(502, "malformed-response");
      return { snapshot };
    } catch {
      return failure(502, "remote-unavailable");
    }
  }

  async preview(input: Record<string, unknown>) {
    const target = typeof input.url === "string" && normalizeGitHubIssueTarget(input.url);
    if (!target || Object.keys(input).length !== 1) return failure(400, "invalid-target");
    const result = await this.read(target);
    if ("status" in result) return result;
    const headSha = await this.workspaces.currentCommit().catch(() => "");
    if (!/^[a-f0-9]{40}$/u.test(headSha)) return failure(409, "local-unavailable");
    const previewId = randomUUID();
    if (this.previews.size >= 32) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(previewId, { target, headSha, revision: result.snapshot.revision, expiresAt: Date.now() + 600_000 });
    return { status: 200, body: { previewId, headSha, snapshot: result.snapshot } };
  }

  async start(input: Record<string, unknown>, bind: (sessionId: string) => boolean, disconnected: () => boolean) {
    if (typeof input.previewId !== "string" || input.confirm !== true || Object.keys(input).length !== 2) {
      return failure(400, "confirmation-required");
    }
    const preview = this.previews.get(input.previewId);
    this.previews.delete(input.previewId);
    if (!preview || preview.expiresAt <= Date.now()) return failure(409, "stale-preview");

    const recheck = async () => {
      const current = await this.read(preview.target);
      if ("status" in current) return current;
      if (disconnected() || current.snapshot.revision !== preview.revision || preview.expiresAt <= Date.now()) {
        return failure(409, "stale-preview");
      }
      if (await this.workspaces.currentCommit().catch(() => "") !== preview.headSha) {
        return failure(409, "local-head-mismatch");
      }
      return current;
    };
    const first = await recheck();
    if ("status" in first) return first;
    let workspace;
    try {
      workspace = await this.workspaces.create(preview.headSha, preview.target.url);
    } catch (error) {
      return error instanceof TaskWorkspaceError ? failure(error.statusCode, error.code) : failure(500, "workspace-unavailable");
    }
    const { sessionId } = workspace;
    this.creating.add(sessionId);
    const directory = this.workspaces.workingDirectoryForSession(sessionId);
    const [last, hints] = await Promise.all([
      recheck(),
      directory ? resolveIssueFileHints(directory, first.snapshot.title + "\n" + first.snapshot.body) : { fileHints: [] },
    ]);
    // A deletion can race the network read. Respect the request to keep the
    // worktree while revoking the association and never issuing the Plan turn.
    if (!this.creating.delete(sessionId) || !this.workspaces.isIssueTask(sessionId, preview.target.url)) {
      return failure(409, "stale-preview");
    }
    try {
      if ("snapshot" in last && !disconnected() && bind(sessionId)) {
        const reference = buildGitHubIssuePrompt(last.snapshot);
        const issuePlanId = randomUUID();
        if (this.plans.size >= 32) this.plans.delete(this.plans.keys().next().value!);
        this.plans.set(issuePlanId, { sessionId, input: { reference, ...hints } });
        setTimeout(() => this.plans.delete(issuePlanId), 120_000).unref();
        return { status: 201, body: {
          sessionId, headSha: preview.headSha, issueUrl: preview.target.url,
          mode: "plan", issuePlanId, prompt: "Prepare a reviewable implementation and tests for " + preview.target.url,
        } };
      }
    } catch {
      // Session construction failed. Release only the newly allocated worktree below.
    }
    try { await this.workspaces.cleanup(sessionId, false); }
    catch { return failure(500, "workspace-cleanup-failed"); }
    return "status" in last ? last : failure(409, "workspace-unavailable");
  }
}
