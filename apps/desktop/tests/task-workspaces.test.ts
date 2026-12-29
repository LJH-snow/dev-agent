import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";

import { createDesktopServer } from "../dist/server.js";
import { DesktopTaskWorkspaceManager } from "../dist/task-workspaces.js";

function start(server: any): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const address = server.address() as any;
      resolve(`http://${address.address}:${address.port}`);
    });
  });
}

function close(server: any): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Desktop tests",
      GIT_AUTHOR_EMAIL: "desktop-tests@example.invalid",
      GIT_COMMITTER_NAME: "Desktop tests",
      GIT_COMMITTER_EMAIL: "desktop-tests@example.invalid",
    },
  }).trim();
}

async function createRepository() {
  const container = await mkdtemp(join(tmpdir(), "dev-agent-desktop-workspace-"));
  const root = join(container, "repo");
  const worktreeDirectory = join(container, "worktrees");
  const workspaceStateFile = join(container, "workspace-state.json");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(root));
  git(root, "init", "--quiet");
  git(root, "config", "user.name", "Desktop tests");
  git(root, "config", "user.email", "desktop-tests@example.invalid");
  git(root, "branch", "-M", "main");
  await writeFile(join(root, "README.md"), "base\n", "utf8");
  git(root, "add", "README.md");
  git(root, "commit", "--quiet", "-m", "initial");
  return { container, root, worktreeDirectory, workspaceStateFile };
}

function fakeSession(sessionId: string, workingDirectory?: string) {
  return {
    id: sessionId,
    workingDirectory,
    async run() {},
  };
}

function createServer(
  repo: Awaited<ReturnType<typeof createRepository>>,
  createdDirectories: Map<string, string>,
) {
  return createDesktopServer({
    session: fakeSession("desktop-default"),
    workspaceRoot: repo.root,
    worktreeDirectory: repo.worktreeDirectory,
    workspaceStateFile: repo.workspaceStateFile,
    createSession: (sessionId, workingDirectory) => {
      if (workingDirectory) createdDirectories.set(sessionId, workingDirectory);
      return fakeSession(sessionId, workingDirectory);
    },
    capabilityToken: "test-capability-token",
  });
}

async function createWorkspace(base: string) {
  const response = await fetch(`${base}/api/workspaces`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-dev-agent-capability": "test-capability-token",
    },
    body: JSON.stringify({}),
  });
  return { response, payload: await response.json() as any };
}

test("a task retains a canonical issue link across restarts and rejects unsafe references", async (t) => {
  const repo = await createRepository();
  t.after(() => rm(repo.container, { recursive: true, force: true }));
  const open = () => new DesktopTaskWorkspaceManager({
    workspaceRoot: repo.root, worktreeDirectory: repo.worktreeDirectory, stateFile: repo.workspaceStateFile,
  });
  const manager = open();
  const issueUrl = "https://github.com/acme/demo/issues/12";
  const task = await manager.create(undefined, issueUrl);
  assert.equal(task.issueUrl, issueUrl);
  assert.equal((await open().list()).workspaces[0].issueUrl, issueUrl);
  for (const value of ["https://evil.example/acme/demo/issues/12", issueUrl + "?token=secret", "acme/demo#12",
    "https://github.com/acme/demo/issues/0", "https://github.com/acme/demo/pull/12"]) {
    await assert.rejects(manager.create(undefined, value), { code: "invalid-issue-url" });
  }
  const state = JSON.parse(await readFile(repo.workspaceStateFile, "utf8"));
  state.workspaces[0].issueUrl = "https://evil.example/acme/demo/issues/12";
  await writeFile(repo.workspaceStateFile, JSON.stringify(state));
  const restored = open();
  assert.equal((await restored.list()).workspaces[0].issueUrl, undefined);
  await restored.create();
  assert.doesNotMatch(await readFile(repo.workspaceStateFile, "utf8"), /evil\.example/);
});

test("Desktop creates an isolated task worktree and assigns its session to that directory", async () => {
  const repo = await createRepository();
  const createdDirectories = new Map<string, string>();
  const server = createServer(repo, createdDirectories);
  const base = await start(server);
  try {
    const { response, payload } = await createWorkspace(base);
    assert.equal(response.status, 201);
    assert.match(payload.sessionId, /^task-[a-z0-9-]+$/);
    assert.equal(payload.branch, `dev-agent/${payload.sessionId}`);
    assert.equal(payload.baseBranch, "main");
    assert.equal(payload.state, "ready");
    assert.equal(payload.changedFiles, 0);
    const expectedWorktree = realpathSync(join(repo.worktreeDirectory, payload.sessionId));
    assert.equal(createdDirectories.get(payload.sessionId), expectedWorktree);
    assert.equal(git(expectedWorktree, "branch", "--show-current"), payload.branch);
    assert.match(payload.directory, new RegExp(payload.sessionId));
    assert.equal(payload.directory.includes(repo.container), false, "the API uses a display path, not the absolute host path");

    const listResponse = await fetch(`${base}/api/workspaces`);
    assert.equal(listResponse.status, 200);
    const list = await listResponse.json() as any;
    assert.equal(list.available, true);
    assert.equal(list.workspaces.length, 1);
    assert.equal(list.workspaces[0].sessionId, payload.sessionId);

    const renameResponse = await fetch(`${base}/api/sessions/${payload.sessionId}/rename`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dev-agent-capability": "test-capability-token",
      },
      body: JSON.stringify({ sessionId: "renamed-task" }),
    });
    assert.equal(renameResponse.status, 409, "a task session cannot be detached from its worktree branch");
  } finally {
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("Desktop exposes bounded task status and a full working-tree diff for comparison", async () => {
  const repo = await createRepository();
  const server = createServer(repo, new Map());
  const base = await start(server);
  try {
    const { payload } = await createWorkspace(base);
    const worktreePath = join(repo.worktreeDirectory, payload.sessionId);
    await writeFile(join(worktreePath, "README.md"), "base\nchanged in isolated task\n", "utf8");

    const listResponse = await fetch(`${base}/api/workspaces`);
    const list = await listResponse.json() as any;
    assert.equal(list.workspaces[0].state, "dirty");
    assert.equal(list.workspaces[0].changedFiles, 1);

    const diffResponse = await fetch(`${base}/api/workspaces/${payload.sessionId}/diff`);
    assert.equal(diffResponse.status, 200);
    const diff = await diffResponse.json() as any;
    assert.equal(diff.sessionId, payload.sessionId);
    assert.equal(diff.files[0].path, "README.md");
    assert.match(diff.diff, /changed in isolated task/);
    assert.equal(diff.truncated, false);
  } finally {
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("Desktop separates committed, staged, unstaged, and untracked task diffs with literal file filtering", async () => {
  const repo = await createRepository();
  const server = createServer(repo, new Map());
  const base = await start(server);
  try {
    const { payload } = await createWorkspace(base);
    const worktreePath = join(repo.worktreeDirectory, payload.sessionId);

    await writeFile(join(worktreePath, "committed.txt"), "committed line\n", "utf8");
    git(worktreePath, "add", "committed.txt");
    git(worktreePath, "commit", "--quiet", "-m", "committed task change");

    await writeFile(join(worktreePath, "both.txt"), "staged line\n", "utf8");
    git(worktreePath, "add", "both.txt");
    await writeFile(join(worktreePath, "both.txt"), "staged line\nunstaged line\n", "utf8");

    await writeFile(join(worktreePath, "literal[1].txt"), "untracked line\n", "utf8");

    const response = await fetch(`${base}/api/workspaces/${payload.sessionId}/diff`);
    assert.equal(response.status, 200);
    const diff = await response.json() as any;
    const byPath = new Map<string, any>(diff.files.map((file: any) => [file.path, file]));
    assert.deepEqual(byPath.get("both.txt").groups, ["staged", "unstaged"]);
    assert.deepEqual(byPath.get("committed.txt").groups, ["committed"]);
    assert.deepEqual(byPath.get("literal[1].txt").groups, ["untracked"]);
    assert.match(diff.sections.find((section: any) => section.group === "staged").diff, /staged line/);
    assert.match(diff.sections.find((section: any) => section.group === "unstaged").diff, /unstaged line/);
    assert.match(diff.sections.find((section: any) => section.group === "committed").diff, /committed line/);
    assert.match(diff.sections.find((section: any) => section.group === "untracked").diff, /untracked line/);

    const selected = await fetch(`${base}/api/workspaces/${payload.sessionId}/diff?path=${encodeURIComponent("literal[1].txt")}`);
    assert.equal(selected.status, 200);
    const selectedDiff = await selected.json() as any;
    assert.equal(selectedDiff.selectedPath, "literal[1].txt");
    assert.deepEqual(selectedDiff.files.map((file: any) => file.path), ["literal[1].txt"]);
    assert.match(selectedDiff.sections.find((section: any) => section.group === "untracked").diff, /untracked line/);

    const missing = await fetch(`${base}/api/workspaces/${payload.sessionId}/diff?path=${encodeURIComponent("missing.txt")}`);
    assert.equal(missing.status, 404);
  } finally {
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("Desktop merges only committed task changes into a clean base worktree", async () => {
  const repo = await createRepository();
  const server = createServer(repo, new Map());
  const base = await start(server);
  try {
    const { payload } = await createWorkspace(base);
    const worktreePath = join(repo.worktreeDirectory, payload.sessionId);
    await writeFile(join(worktreePath, "task.txt"), "isolated result\n", "utf8");
    git(worktreePath, "add", "task.txt");
    git(worktreePath, "commit", "--quiet", "-m", "task result");

    const mergeResponse = await fetch(`${base}/api/workspaces/${payload.sessionId}/merge`, {
      method: "POST",
      headers: { "x-dev-agent-capability": "test-capability-token" },
    });
    assert.equal(mergeResponse.status, 200);
    assert.equal((await readFile(join(repo.root, "task.txt"), "utf8")), "isolated result\n");
    assert.equal(git(repo.root, "status", "--porcelain"), "");
  } finally {
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("Desktop aborts a real merge conflict and restores the clean base checkout", async () => {
  const repo = await createRepository();
  const server = createServer(repo, new Map());
  const base = await start(server);
  try {
    const { payload } = await createWorkspace(base);
    const worktreePath = join(repo.worktreeDirectory, payload.sessionId);
    await writeFile(join(worktreePath, "README.md"), "task side\n", "utf8");
    git(worktreePath, "add", "README.md");
    git(worktreePath, "commit", "--quiet", "-m", "task conflicting change");
    await writeFile(join(repo.root, "README.md"), "base side\n", "utf8");
    git(repo.root, "add", "README.md");
    git(repo.root, "commit", "--quiet", "-m", "base conflicting change");

    const response = await fetch(base + "/api/workspaces/" + payload.sessionId + "/merge", {
      method: "POST",
      headers: { "x-dev-agent-capability": "test-capability-token" },
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json() as any).code, "merge-failed");
    assert.equal(git(repo.root, "status", "--porcelain"), "");
    assert.equal(await readFile(join(repo.root, "README.md"), "utf8"), "base side\n");
  } finally {
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("Desktop refuses merge when the base contains staged and untracked user files", async () => {
  const repo = await createRepository();
  const server = createServer(repo, new Map());
  const base = await start(server);
  try {
    const { payload } = await createWorkspace(base);
    const worktreePath = join(repo.worktreeDirectory, payload.sessionId);
    await writeFile(join(worktreePath, "task.txt"), "isolated task change\n", "utf8");
    git(worktreePath, "add", "task.txt");
    git(worktreePath, "commit", "--quiet", "-m", "committed task change");
    await writeFile(join(repo.root, "staged-local.txt"), "staged base data\n", "utf8");
    git(repo.root, "add", "staged-local.txt");
    await writeFile(join(repo.root, "untracked-local.txt"), "untracked base data\n", "utf8");

    const response = await fetch(base + "/api/workspaces/" + payload.sessionId + "/merge", {
      method: "POST",
      headers: { "x-dev-agent-capability": "test-capability-token" },
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json() as any).code, "base-worktree-dirty");
    const status = git(repo.root, "status", "--porcelain");
    assert.match(status, /A  staged-local\.txt/);
    assert.match(status, /\?\? untracked-local\.txt/);
    assert.equal(await readFile(join(repo.root, "staged-local.txt"), "utf8"), "staged base data\n");
    assert.equal(await readFile(join(repo.root, "untracked-local.txt"), "utf8"), "untracked base data\n");
    assert.equal(existsSync(join(repo.root, "task.txt")), false);
  } finally {
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("Changes Center reports a staged rename against its destination path", async () => {
  const repo = await createRepository();
  const server = createServer(repo, new Map());
  const base = await start(server);
  try {
    const { payload } = await createWorkspace(base);
    const worktreePath = join(repo.worktreeDirectory, payload.sessionId);
    git(worktreePath, "mv", "README.md", "renamed task file.md");

    const listResponse = await fetch(`${base}/api/workspaces`);
    assert.equal(listResponse.status, 200);
    const list = await listResponse.json() as any;
    assert.equal(list.workspaces[0].state, "dirty");
    assert.equal(list.workspaces[0].changedFiles, 1);

    const diffResponse = await fetch(`${base}/api/workspaces/${payload.sessionId}/diff`);
    assert.equal(diffResponse.status, 200);
    const diff = await diffResponse.json() as any;
    const destination = diff.files.find((file: any) => file.path === "renamed task file.md");
    assert.ok(destination, "the renamed destination remains visible in Changes Center");
    assert.equal(destination.status, "R");
    assert.deepEqual(destination.groups, ["staged"]);
  } finally {
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("cleanup preserves ignored task files and exposes only bounded path metadata", async () => {
  const repo = await createRepository();
  await writeFile(join(repo.root, ".gitignore"), "*.secret\n", "utf8");
  git(repo.root, "add", ".gitignore");
  git(repo.root, "commit", "--quiet", "-m", "ignore local task data");
  const server = createServer(repo, new Map());
  const base = await start(server);
  try {
    const { payload } = await createWorkspace(base);
    const worktreePath = join(repo.worktreeDirectory, payload.sessionId);
    const ignoredPath = join(worktreePath, "local.secret");
    await writeFile(ignoredPath, "sensitive ignored contents\n", "utf8");

    const listingResponse = await fetch(base + "/api/workspaces");
    assert.equal(listingResponse.status, 200);
    const listing = await listingResponse.json() as any;
    const workspace = listing.workspaces.find((item: any) => item.sessionId === payload.sessionId);
    assert.equal(workspace.ignoredPaths, 1);
    assert.equal(workspace.changedFiles, 0);
    assert.equal(workspace.dirty, false);

    const diffResponse = await fetch(base + "/api/workspaces/" + payload.sessionId + "/diff");
    assert.equal(diffResponse.status, 200);
    const diff = await diffResponse.json() as any;
    const ignored = diff.files.find((file: any) => file.path === "local.secret");
    assert.ok(ignored);
    assert.equal(ignored.status, "!!");
    assert.deepEqual(ignored.groups, ["ignored"]);
    assert.doesNotMatch(diff.diff, /sensitive ignored contents/);

    const cleanup = await fetch(base + "/api/workspaces/" + payload.sessionId, {
      method: "DELETE",
      headers: { "x-dev-agent-capability": "test-capability-token" },
    });
    assert.equal(cleanup.status, 409);
    assert.equal((await cleanup.json() as any).code, "workspace-ignored-files");
    assert.equal(await readFile(ignoredPath, "utf8"), "sensitive ignored contents\n");
    assert.equal(git(worktreePath, "rev-parse", "--show-toplevel"), await realpath(worktreePath));
  } finally {
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("Desktop reports an unresolved merge when automatic conflict abort fails", async () => {
  const repo = await createRepository();
  const server = createServer(repo, new Map());
  const base = await start(server);
  const originalPath = process.env.PATH;
  const originalRealGit = process.env.DEV_AGENT_TEST_REAL_GIT;
  try {
    const { payload } = await createWorkspace(base);
    const worktreePath = join(repo.worktreeDirectory, payload.sessionId);
    await writeFile(join(worktreePath, "README.md"), "task side\n", "utf8");
    git(worktreePath, "add", "README.md");
    git(worktreePath, "commit", "--quiet", "-m", "task conflicting change");
    await writeFile(join(repo.root, "README.md"), "base side\n", "utf8");
    git(repo.root, "add", "README.md");
    git(repo.root, "commit", "--quiet", "-m", "base conflicting change");

    const realGit = process.env.PATH?.split(delimiter).map((directory) => join(directory, "git")).find(existsSync);
    assert.ok(realGit, "the fixture resolves a real Git executable before installing its wrapper");
    const wrapperDirectory = join(repo.container, "git-wrapper");
    await mkdir(wrapperDirectory);
    const wrapperPath = join(wrapperDirectory, "git");
    await writeFile(wrapperPath, [
      "#!/bin/sh",
      "if [ \"$1\" = \"merge\" ] && [ \"$2\" = \"--abort\" ]; then",
      "  exit 1",
      "fi",
      "exec \"$DEV_AGENT_TEST_REAL_GIT\" \"$@\"",
      "",
    ].join("\n"), "utf8");
    await chmod(wrapperPath, 0o755);
    process.env.DEV_AGENT_TEST_REAL_GIT = realGit;
    process.env.PATH = wrapperDirectory + delimiter + (originalPath ?? "");

    const response = await fetch(base + "/api/workspaces/" + payload.sessionId + "/merge", {
      method: "POST",
      headers: { "x-dev-agent-capability": "test-capability-token" },
    });
    assert.equal(response.status, 409);
    const result = await response.json() as any;
    assert.match(git(repo.root, "status", "--porcelain"), /^UU README\.md$/);
    assert.match(await readFile(join(repo.root, "README.md"), "utf8"), /<<<<<<< HEAD/);
    assert.equal(result.code, "merge-recovery-failed");
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalRealGit === undefined) delete process.env.DEV_AGENT_TEST_REAL_GIT;
    else process.env.DEV_AGENT_TEST_REAL_GIT = originalRealGit;
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("Desktop cleanup preserves staged and untracked task changes", async () => {
  for (const kind of ["staged", "untracked"] as const) {
    const repo = await createRepository();
    const server = createServer(repo, new Map());
    const base = await start(server);
    try {
      const { payload } = await createWorkspace(base);
      const worktreePath = join(repo.worktreeDirectory, payload.sessionId);
      const fileName = kind === "staged" ? "staged-local.txt" : "untracked-local.txt";
      const contents = kind + " task data\n";
      await writeFile(join(worktreePath, fileName), contents, "utf8");
      if (kind === "staged") git(worktreePath, "add", fileName);

      const response = await fetch(base + "/api/workspaces/" + payload.sessionId, {
        method: "DELETE",
        headers: { "x-dev-agent-capability": "test-capability-token" },
      });
      assert.equal(response.status, 409, kind + " changes must block cleanup");
      assert.equal((await response.json() as any).code, "workspace-dirty");
      assert.equal(await readFile(join(worktreePath, fileName), "utf8"), contents);
      assert.equal(git(worktreePath, "rev-parse", "--show-toplevel"), await realpath(worktreePath));
    } finally {
      await close(server);
      await rm(repo.container, { recursive: true, force: true });
    }
  }
});

test("Desktop refuses destructive cleanup for dirty task worktrees and cleans after they are clean", async () => {
  const repo = await createRepository();
  const server = createServer(repo, new Map());
  const base = await start(server);
  try {
    const { payload } = await createWorkspace(base);
    const worktreePath = join(repo.worktreeDirectory, payload.sessionId);
    await writeFile(join(worktreePath, "README.md"), "uncommitted change\n", "utf8");

    const refused = await fetch(`${base}/api/workspaces/${payload.sessionId}`, {
      method: "DELETE",
      headers: { "x-dev-agent-capability": "test-capability-token" },
    });
    assert.equal(refused.status, 409);
    assert.equal(git(worktreePath, "rev-parse", "--show-toplevel"), await realpath(worktreePath));

    git(worktreePath, "checkout", "--", "README.md");
    const cleaned = await fetch(`${base}/api/workspaces/${payload.sessionId}`, {
      method: "DELETE",
      headers: { "x-dev-agent-capability": "test-capability-token" },
    });
    assert.equal(cleaned.status, 200);
    const result = await cleaned.json() as any;
    assert.equal(result.cleaned, true);
    assert.equal(result.branchRetained, true, "unmerged branch history is preserved during cleanup");

    const listResponse = await fetch(`${base}/api/workspaces`);
    const list = await listResponse.json() as any;
    assert.equal(list.workspaces[0].state, "cleaned");
  } finally {
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("Desktop reports a missing task worktree and refuses cleanup", async () => {
  const repo = await createRepository();
  const server = createServer(repo, new Map());
  const base = await start(server);
  try {
    const { payload } = await createWorkspace(base);
    const worktreePath = join(repo.worktreeDirectory, payload.sessionId);
    await rm(worktreePath, { recursive: true, force: true });

    const listingResponse = await fetch(base + "/api/workspaces");
    assert.equal(listingResponse.status, 200);
    const listing = await listingResponse.json() as any;
    assert.equal(listing.workspaces[0].state, "missing");

    const diffResponse = await fetch(base + "/api/workspaces/" + payload.sessionId + "/diff");
    assert.equal(diffResponse.status, 404);
    assert.equal((await diffResponse.json() as any).code, "workspace-missing");

    const cleanup = await fetch(base + "/api/workspaces/" + payload.sessionId, {
      method: "DELETE",
      headers: { "x-dev-agent-capability": "test-capability-token" },
    });
    assert.equal(cleanup.status, 404);
    assert.equal((await cleanup.json() as any).code, "workspace-missing");
  } finally {
    await close(server);
    await rm(repo.container, { recursive: true, force: true });
  }
});

test("Desktop restores the isolated working directory when a task session is reloaded", async () => {
  const repo = await createRepository();
  const firstSessions = new Map<string, string>();
  const firstServer = createServer(repo, firstSessions);
  const firstBase = await start(firstServer);
  let sessionId = "";
  let workspacePath = "";
  try {
    const { payload } = await createWorkspace(firstBase);
    sessionId = payload.sessionId;
    workspacePath = join(repo.worktreeDirectory, sessionId);
  } finally {
    await close(firstServer);
  }

  const restoredSessions = new Map<string, string>();
  const restoredServer = createServer(repo, restoredSessions);
  const restoredBase = await start(restoredServer);
  try {
    const status = await fetch(`${restoredBase}/api/status?sessionId=${encodeURIComponent(sessionId)}`);
    assert.equal(status.status, 200);
    assert.equal(restoredSessions.get(sessionId), realpathSync(workspacePath));
  } finally {
    await close(restoredServer);
    await rm(repo.container, { recursive: true, force: true });
  }
});
