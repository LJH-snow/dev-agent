# Desktop

dev-agent's desktop shell: a local web server with a streaming chat UI that wraps
the same `AgentLoop` used by the CLI. It reuses the existing `@dev-agent/*`
packages (agent-core, model, tools, mcp, executor) and needs no Electron or
native dependencies — just Node.js.

## Running

```bash
pnpm install
pnpm --filter @dev-agent/desktop run build
pnpm --filter @dev-agent/desktop run start
```

Then open the printed URL (default `http://127.0.0.1:4317`) in a browser.

The browser entrypoint keeps the requested port fixed. If `4317` already
serves a healthy dev-agent workbench, a second start reuses that instance and
prints the same URL. It never silently advances to `4318` or another port. If
an unrelated process owns the port, startup stops with an explicit error; set
`DEV_AGENT_DESKTOP_PORT` to a deliberate free port or stop that process.

From the repository root on macOS, the same server can run inside the native
Signal Loom window:

```bash
./script/build_and_run.sh
./script/build_and_run.sh --verify
./script/build_and_run.sh --package
```

The script stages `dist/Signal Loom Desktop.app` and chooses an ephemeral
localhost port for the embedded server, so it does not compete with a browser
instance on port `4317`. `--package` writes
`dist/Signal Loom Desktop-local.zip` and its `.sha256` sidecar without
launching the app. The archive is checkout-bound: it records the current
project root and Node executable path, expects Node.js, and does not bundle a
runtime. This local shell is not Developer ID signed or notarized. The
default launcher starts the app executable from the terminal context because
macOS privacy controls can restrict a non-Developer-ID-signed app launched
through Finder or LaunchServices from reading a checkout under `Desktop` or
`Documents`. Set `DEV_AGENT_DESKTOP_LAUNCH_SERVICES=1` to use `/usr/bin/open -n`
explicitly and grant the app folder access in System Settings if macOS asks for
it.

The Desktop shell uses the same Signal Loom workbench language as the rich CLI:
the checked-in [`signal-loom.svg`](public/signal-loom.svg) asset supplies the
header mark and the native app icon, while the existing status, conversation,
approval, validation, and evidence surfaces remain backed by the current
server contracts. The SVG is served as a local static asset and does not add a
runtime dependency.

The browser workbench uses a Codex-inspired layout: a collapsible workspace
rail, session discovery controls, a centered conversation canvas, a sticky
blue-focus composer, and a collapsible Runtime Inspector panel. On wide
windows both panels occupy their own columns; at narrower widths the Inspector
becomes a drawer and the rail can collapse to a compact control strip. This
changes presentation only; the existing queue, turn ownership, approvals,
replay, and SSE contracts remain in place. Selecting a session restored from
disk also materializes its metadata status on demand, so the Inspector stays
usable after switching sessions.

Configure the model provider the same way as the CLI, via environment variables:

- `DEV_AGENT_MODEL_PROVIDER` — `ollama` (default), `openai`, `anthropic`, `gemini`
- `DEV_AGENT_MODEL` — model id
- `DEV_AGENT_DESKTOP_GITHUB` — set to `1` to explicitly enable read-only GitHub Issue lookup, PR review, CI diagnosis, open-PR listing, and repair verification via local `gh`. Remote checks and failed-log excerpts are tied to the PR head commit. Neither route posts reviews, pushes commits, nor reruns workflows.
- Provider-specific keys: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OLLAMA_BASE_URL`
- `DEV_AGENT_DESKTOP_HOST` / `DEV_AGENT_DESKTOP_PORT` — bind address (default `127.0.0.1:4317`)
- `DEV_AGENT_MEMORY_FILE` — session memory file (defaults to `~/.dev-agent/sessions/desktop-default.json`)
- `DEV_AGENT_EXECUTION_HISTORY_FILE` — optional private JSON file for bounded
  terminal run history (defaults to `~/.dev-agent/desktop-execution-history.json`).
- `DEV_AGENT_MAX_CONTEXT_CHARS` — optional conversation-history budget; oldest
  entries are dropped first (never splitting a tool call from its results)
- `DEV_AGENT_SUMMARIZE_CONTEXT` — `1`/`true`/`yes` replaces the dropped history
  with a model-written `[summary]` digest instead of the omission notice
- `DEV_AGENT_SUMMARY_MAX_CHARS` — cap for that digest (default 2000 characters)
- `DEV_AGENT_APPROVAL` — `deny-dangerous` blocks the built-in dangerous command
  patterns and filesystem writes outside the working directory; `ask` shows the
  flagged call in the chat and waits for an Allow/Deny click; `review-writes`
  shows the real filesystem diff and applies it only after Allow. Without a
  client to answer, `ask` and `review-writes` stay conservative and deny.
- `DEV_AGENT_APPROVAL_TIMEOUT_MS` — how long an `ask` prompt may stay unanswered
  before it is denied (default 120000).
- `DEV_AGENT_SSE_MAX_BYTES` — how many bytes one SSE stream may buffer before the
  server stops it (default 32 MiB). A client that stops reading cannot make the
  desktop server buffer without bound; the stream gets an `error` event and the
  run is aborted.
- `DEV_AGENT_MCP_SERVERS` — optional JSON array of MCP stdio server configs;
  when unset, the `mcpServers` array in `~/.dev-agent/config.json` is used.
  Each entry can set `name`, `command`, `args`, `env`, and `timeoutMs` (default
  30 seconds).

Both surfaces also read the `approval` section of `~/.dev-agent/config.json`:
`allow` lists command substrings that always pass (`"npm test"`), `deny` adds
regular expressions to the dangerous table. The same file's `pricing` section
(model-name prefix to `inputPerMillion` / `outputPerMillion`) lets the header
show an estimated USD cost next to the token counter; without a matching entry
only tokens are shown. The same config file may set
`"validation": { "policy": "default" }` (or the flat `validationPolicy` key);
`DEV_AGENT_VALIDATION_POLICY` overrides it. Only `fast`, `default`, and `strict`
are accepted, and validation command fields are deliberately not configurable.

## Team board and code evals

The two buttons above the chat open a shared, keyboard-accessible dialog. When visible, the board checks for active runs every 1.5 seconds and for new runs every 7 seconds while idle. Select a history entry to inspect an earlier run. Closing the dialog leaves running work alone.

- **Team board** groups tasks by dependency stage. Expand cards for model, attempts, elapsed time, usage, conflicts, changed file counts and validation. A confirmed Desktop plan sends the entered brief to an architect and a tester. Their summaries go to a reviewer. The workers have no tools, project files or session transcript. They can run in parallel when budgets permit. The most recent five successful plans can show bounded replies until server shutdown. CLI worktree executions and merge decisions appear as metadata and remain controlled by the originating CLI.
- **Code evals** uses fixed tasks with no project files. Select a primary model, optional second model, inference effort, up to three attempts and one or more cases. The dialog shows the maximum number of calls before confirmation. **Allow longer answers for this run** increases each attempt from 1,536 tokens and 90 seconds to 4,096 tokens and 300 seconds. The selected profiles are fixed for the run. The global model routing budget settings apply to a fresh, shared run ledger. A configured token or cost limit serializes planning calls. [Scoring details and CLI options](../../evals/README.md#coding-evaluations) describe what each number means.
- **Ownership** is process-local. Only the originating Desktop server can cancel its active plan or evaluation. Saved records cannot start work, approve a merge or grant access to a model. Other processes can monitor a run. An interrupted process leaves a stale record that is marked interrupted after two minutes. Failed writes are surfaced in the interface.

Use **Repeat run** on a completed saved evaluation to review its original model identities, cases and per-attempt limits. The separate new-evaluation form does not change these settings. Repeating requires confirmation. The server rechecks the saved revision and rejects changed model or budget settings until Desktop is restarted. A result shows changes against its source, or the latest eligible earlier run for a new evaluation. Use **Baseline** to inspect an older result without sending a model request. **View baseline** opens the corresponding report.

For a read-only comparison, send GET `/api/coding-evals?compare=BASE_ID,CURRENT_ID`. For a repeat, POST exactly `{ repeatOf, revision, confirm: true }` to `/api/coding-evals` using the chosen report's `runId` and `repeatRevision` from the list. A revision is available only for repeatable reports. A changed or missing source returns 409. See [repeat and compare](../../evals/README.md#repeat-and-compare).

The loopback APIs use the Desktop capability header for reads, writes and downloads when enabled. GET `/api/team-board` and `/api/coding-evals` return model options and recent runs. POST to the same paths with `confirm: true` and either `{ prompt, modelId }` or `{ caseIds, modelIds, maxAttempts, effort?, extendedOutput? }` returns a run ID. DELETE `/<runId>` under the matching path requests cancellation. GET `/api/coding-evals/<runId>/report` downloads the metadata for a terminal run. This server allows one active Desktop plan or evaluation at a time.

## Project memory and model routing

Open **Inspector → Project memory** to extract suggestions from local documentation, review their category and source, or enter a note. Confirm individual changes. Use **Edit** on a saved note to load it into the form; saving an edit preserves its id, requires the reviewed revision, and resets recall unless **Allow recall** is checked again for the new text. The optional **Allow recall** checkbox is off by default. Opted-in notes may be sent to the selected model on related turns. A task worktree shares its parent project's notes. Search is local. The last turn highlights which notes were referenced. See [CLI memory controls](../cli/README.md#confirmed-project-memory) for storage and limits.

**Inspector → Model routing** shows the active policy, recent choice and reason, usage and cost, and per-tier provider outcomes. Set `routing.profiles` in `~/.dev-agent/config.json` to enable model selection. The [local example](../../configs/model-routing.local.example.json) assumes two installed Ollama models. Manual changes apply to the current session's next turn. An explicit model or provider environment setting locks model choice. Restarting clears the performance window and budget ledger. Estimates for a mixed-model history are omitted when the active ledger does not cover it.

When a coding tier has two or more distinct models, **Use coding evaluations** lets a session prefer [eligible project results](../../evals/README.md#use-results-for-routing) in Auto mode. The setting defaults to off unless `routing.useEvaluations` is enabled in the user config. Higher scores can take priority over price within the configured budget. A managed task uses its parent project's reports. The panel also displays any explicit `routing.taskTiers` mappings for bug fixes, features and refactoring.

Enter a draft and choose **Preview draft**. The local Desktop service resolves the proposed route and estimates the first request without sending text to any model. Editing the draft invalidates the preview. **Prepare comparison** fills the form for two matching candidates when there is no usable result. Review the choices and confirm before running. **View report** opens the exact comparison behind a decision. If that report has expired from history the UI says so.

The server accepts loopback requests on `/api/project-memory` and `/api/model-routing`. Both reads and writes require the Desktop capability when configured. The query `?suggest=1` requests new suggestions. Add, accept, edit, recall and forget require confirmation. Editing, changing recall or forgetting an existing note also requires its reviewed revision; edits reset recall unless the request explicitly reconfirms it. The routing endpoint accepts a POST for an idle session with `sessionId` and exactly one of `mode`, `useEvaluations` (boolean), or `preview` (a nonempty draft up to 65,536 UTF-16 code units).

## Develop from a GitHub Issue

Start Desktop in the project checkout with `DEV_AGENT_DESKTOP_GITHUB=1` and an authenticated local `gh`. The project's fetch and push URLs for `origin` must both identify the source repository on github.com. Use a branch with a committed HEAD.

1. In **Inspector → Develop from a GitHub Issue**, paste an open Issue URL and select **Preview**. Check the title, description, truncation notice and local base commit. Preview only reads GitHub and local Git metadata.
2. Optionally select parallel analysis. Two extra model calls consider acceptance criteria and test strategy independently, without tools, with up to 384 output tokens and 20 seconds each. A failed analysis can be omitted. Model usage is recorded when the provider supplies it.
3. Confirm **Start isolated plan** to create a linked worktree at the reviewed commit and send the previewed text to your configured model. Existing uncommitted changes in the parent checkout stay there. If the issue or HEAD changes, preview again. The agent can inspect code and propose edits in Plan mode. It may ask for missing requirements.
4. For a proposed change set, choose **Run checks before applying** to record a baseline. This optional action runs the project's existing checks in the task worktree. Prepare any required dependencies there first and keep the tree clean. Only run checks for projects you trust. Review the diff and apply or reject the plan separately.
5. After Apply, inspect the **Validation center** for new, fixed, pre-existing and unknown failures. Review any Autofix proposal before applying it. **Review diff** shows task changes. **Download PR draft** creates local Markdown with the issue link, file list, last local validation and comparison. Review it before sharing. Commit, push and open a PR separately using your existing Git workflow or the [confirmed CLI actions](../cli/README.md#guarded-github-workflow).

The main planner receives up to eight filenames matching the Issue, drawn from the committed Git tree. Matching reads names and modes only, skips symlinks and private-looking paths, and falls back to normal exploration if the tree listing exceeds 1 MiB or takes more than three seconds. The optional analysis calls do not receive these hints. Ollama Issue planning uses temperature zero and up to 1,024 output tokens per model call. The plan pauses for review as soon as a preview is ready. Two identical failed tool calls stop the planning loop. The review card flags newly added Node test commands in documentation if the tracked tree and proposed edits both lack a package.json file. The warning is advisory and never triggers a command.

Each baseline lives in memory for up to one hour. Comparison requires the same session, worktree, branch, HEAD, planned paths, policy and checks. A failed-only rerun, unrelated changed files or missing evidence can make the comparison inconclusive. Case counts require complete flat Node test TAP or spec reports and unambiguous case names. Check-level results are available for other formats. The baseline keeps fingerprints and outcomes, excluding raw test names, logs and command strings. A comparison does not turn a failed validation into a pass. Recognized pnpm startup failures, including an empty package selection, are reported as blocked. Prepare the missing dependencies or package scripts before retrying. Check the proposed text and any suggested commands, especially for a documentation-only change where the automatic check covers whitespace.

**CI repairs after restart.** Select a saved repair task, open **Delivery loop** and choose **Verify repair** to fetch current checks. The delivery report includes the last recorded verdict and timestamp. Reopening the app makes no remote verification request. Deleting the session or cleaning up its worktree removes the GitHub association. Tasks created before this storage format lack a recoverable CI snapshot.

## Autofix Review Loop

`POST /api/autofix` prepares a repair review for the latest failed or blocked
validation. Its optional `maxAttempts` field must be an integer from **1 to 3**
(default **3**, including the initial preview). The budget is fixed for the
session's repair loop; omitting it on later requests does not reset the counter.

Every attempt requires human review and `POST /api/plans/apply`. Apply reuses the
stored change set and trusted validation without another model call. Only a
matching **failed** revalidation permits another user-triggered Autofix preview;
passing, blocked, missing, or unrelated validation stops the loop. This is not an
autonomous apply/retry loop. The `plan-review` SSE event includes `autofix.attempt`
and `autofix.maxAttempts` metadata.

Cancellation, disconnect, timeout, discard, changed validation, and apply/file
conflicts invalidate Autofix authority. Managed task worktrees are verified before
planning and applying; cleaned, missing, and mismatched worktrees are refused.
Pending Autofix reviews are not revived after server restart or session rename.
Ordinary plan reviews retain their existing cancellation/retry behavior.

Target lookup, planning, and apply each have a 120-second deadline. Embedding hosts
may lower this with `DesktopServerOptions.autofixTimeoutMs` (1–120,000 ms).
Late worker events cannot restore an invalidated review. Session budgets and
review authority are in-memory, not durable execution permissions.

## How it works

- `src/index.ts` — entry point; starts the server.
- `src/server.ts` — HTTP server. Serves the static chat UI, exposes `GET /health`
  and the metadata-only `GET /api/status` endpoint, and streams chat responses
  from `POST /api/chat` as Server-Sent Events.
- `src/status.ts` — allowlisted status model shared by the server, session, and
  status panel. It intentionally excludes secrets, absolute paths, source text,
  command arguments, and raw exception details. The managed-runtime summary is
  sanitized before serialization, even when injected by a custom host.
- src/execution-center.ts — bounded metadata-only aggregation of session run
  stages, approval waits, tool names, durations, and current runtime state.
- src/execution-history.ts — persists only terminal run metadata with a 1 MiB
  total cap and at most 50 records per session; replay events never reach disk.
- `src/chat-session.ts` — builds the `AgentLoop` with the default tools and model
  provider, optionally connects configured MCP stdio servers, and bridges its
  `onToken` / `onReasoning` / `onToolCall` / `onToolProgress` / `onToolResult` /
  `onValidation` / `onTurn` callbacks to SSE events.
- `public/index.html` — single-page chat UI (vanilla JS, no build step) that
  renders streaming tokens live, shows tool call/result activity, renders
  validation cards next to reviewed-change Undo actions, displays the
  metadata-only runtime status panel, and aggregates the live run, tool,
  approval, validation, reasoning, completion, cancellation, and error events into a
  metadata-safe Run timeline. Prompts submitted during an active run stay in a
  bounded per-session FIFO queue, and each turn owns its prompt, response,
  reasoning, tool, approval, validation, and terminal state. Switching sessions
  preserves background work and recovers bounded completed output; terminal
  turns reject late stream frames. The timeline resets when the active session
  or run changes and never persists raw tool inputs, outputs, secrets, or paths.
  Waiting prompts submitted during an active run survive a page reload in the
  same browser tab through bounded `sessionStorage`; active requests,
  transcripts, reasoning, tool output, and cross-tab queue state are never
  persisted. A compact, localized checkpoint panel can create a history anchor,
  list existing anchors, and rewind only after an explicit confirmation.
- `public/github-delivery-loop-ui.js` — read-only "Delivery loop" panel that
  lists a repository's open PRs with per-PR CI rollups, jumps into the existing
  PR review and CI diagnosis panels on row selection, and, when the active
  session has CI repair lineage, offers **Verify repair**: a human-initiated,
  read-only re-check of remote CI compared against the recorded failing head
  (`repaired | improved | unresolved | inconclusive`). It never pushes,
  comments, reruns workflows, or mutates GitHub state.
- `public/scheduled-tasks-ui.js` — "Scheduled tasks" panel over a bounded local
  scheduler (`src/scheduled-tasks.ts`): persisted definitions on an
  `interval` (≥15 min) or `daily HH:MM` cadence, a one-minute unref'd tick, and
  a bounded per-schedule run history. The only built-in job kind is the
  read-only `ci-watch` watcher, which reuses the delivery-loop loaders to
  summarize open-PR CI state into a digest record. Schedules are session-free
  (task center rows stay session-scoped); overdue schedules catch up exactly
  once after downtime; the tick timer never keeps the process alive.
- public/execution-center.js — compact bilingual execution overview over the
  read-only GET /api/execution-center snapshot. It discards stale responses,
  renders with text nodes, focuses the selected session, and exposes Stop, Trace,
  Validation, and Autofix shortcuts by reusing the existing guarded actions.
  It also loads the selected session's recent terminal run history without
  exposing replay events or raw tool content.

## API

All POST JSON endpoints require a JSON object body and accept at most `1 MiB`
of request body. Malformed JSON returns `400 request body must be valid JSON`;
non-object JSON returns `400 request body must be a JSON object`. A larger body
returns `413`; the server does not echo the body, path, or raw error.
Static responses under `/public/` are also capped at `1 MiB`; an oversized file
returns `413` without echoing the path, contents, or raw error.
The server checks the file size with `stat` before reading, so an oversized
static file is rejected without loading its bytes into memory.
Static symlink requests, including the root static asset, are resolved to real
paths and must remain inside the real public directory; escaped or broken
symlinks return a clean `404`.
A trimmed `changeSetId` passed to rollback or validation rerun may contain at
most `96` characters; a longer change set ID returns `400` before calling the
session.
Evidence query filters for `changeSetId` and `validationId` are also capped at
`96` trimmed characters; a longer evidence query filter returns `400` without
selecting evidence.
An approval request ID may contain at most `96` characters; a longer approval
ID returns `400` before the approval lookup.

- `GET /` — chat UI, including the runtime status panel.
- `GET /health` — lightweight liveness response with the executor mode.
- `GET /api/status?sessionId=<id>` — metadata-only status for the selected
  session. The response reports executor, Node runtime, provider, model,
  approval mode, validation policy, the latest validation result, and whether the
  session is currently busy.
  Status loading is stale-safe: a new status request aborts the previous status
  request, and a response for a stale request or stale session does not render.
  It always includes a managed-runtime summary. `state` is `unsupported`,
  `missing`, `installed`, `corrupt`, or `unavailable`; `target` is one of the
  four supported runtime targets, `version` appears only when the installed
  binary has been verified, and `reason` is a stable diagnostic rather than raw
  error text.
  It may include a safe `workspace.label` derived from the working directory
  and an `mcp` summary with configured/connected counts only. It does not
  expose MCP commands, args, env, or absolute paths.
  It never returns API keys, environment values, absolute paths, source text,
  command arguments, or raw provider/tool errors. Unknown sessions return a
  generic `404` response. Unexpected internal failures return a generic `500`
  `request failed` response instead of leaking the thrown diagnostic.
- `GET /api/sessions` — the default session id plus stored session files from
  `DEV_AGENT_SESSION_DIR` (`~/.dev-agent/sessions` by default), newest first.
  The fixed session listing holds at most `256` summaries; active/default
  sessions are retained first, and summaries are then filled in stable filename
  order.
  Each summary includes a metadata-only `evidenceSummary` with retained counts,
  effective limits, and the number/reason for protected applied guards.
- `GET /api/sessions/<id>/messages` — the stored transcript of one session,
  returned as `{ messages, validations, changeSets, evidenceSummary }`; validation
  and applied change-set evidence stay separate from the model message list. The
  summary always describes the whole session, while optional query filters
  `changeSetId`, `validationId`, and `status` (`passed`, `failed`, `skipped`, or
  `blocked`) narrow only the evidence arrays without removing messages. An
  oversized evidence query filter returns `400` without selecting evidence.
  An invalid `status` returns a structured `400` response.
  The fixed history response is capped at `1 MiB`; an oversized transcript
  returns `413` without echoing the transcript, path, or raw error.
  History loading is stale-safe: a new history request aborts the previous
  history request, and a response for a stale request or stale session does not
  render.
- `GET /api/sessions/<id>/run` — the latest bounded in-memory run snapshot for
  the session. It returns a stable `runId`, monotonic `sequence`, lifecycle
  status, metadata-only replay events, and unfinished assistant/reasoning/tool/
  approval fragments. Pass `?after=<sequence>` to request only later events.
  Retained replay is capped by event count and bytes; tool inputs, raw tool
  output, review diffs, and raw provider errors are never included. Unknown
  sessions return `404`, and invalid cursors return `400`.
- `GET /api/execution-center` — bounded metadata-only aggregate for up to 256
  sessions. It reports active, waiting, completed, failed, and aborted counts,
  per-session stage/tool/approval metadata, and an allowlisted runtime subset
  for the active session. It never returns prompts, tool output, commands,
  arguments, environment values, credentials, or absolute paths; oversized
  snapshots return 413.
- `GET /api/execution-center?historySessionId=<id>` — adds up to 50 recent
  terminal run summaries for one known session. Records contain only run id,
  terminal status, timestamps, duration, sequence, and bounded counters.
- `GET /api/sessions/<id>/trace` — returns the bounded, metadata-only run
  trace. The Runtime Inspector `Trace` action renders run/span timing, status,
  turn/token totals, and bounded dropped counters only. It does not show prompt
  text, tool inputs, tool output, diffs, absolute paths, credentials, or raw
  provider errors. Legacy sessions without a trace return `404`, and a response
  above `256 KiB` returns `413`.
- `DELETE /api/sessions/<id>` — delete a session's memory file and drop it from
  the in-memory registry; unknown ids return `404`.
- If a chat, validation, or cleanup request is already running in the session,
  deletion fails closed with `409`; the running request and memory file stay
  untouched.
- While rollback is active, rollback, deletion, and rename fail closed with
  `409`; chat, validation, and cleanup use the same active-session guard, and
  the active rollback is the only mutation that runs.
- `POST /api/sessions/<id>/rename` — body `{ "sessionId": "new-id" }`; moves the
  memory file, answers `409` when the target exists and `404` when the source is
  missing. Renaming to the current id is idempotent (`200` with
  `renamed: false`) when the session exists, and `404` when it does not.
  Rename also fails closed with `409` while the same session has an active
  chat, validation, cleanup, or rollback request, or when the active target is
  another session. Rename locks both the source and target while it runs, so a
  concurrent rename cannot duplicate the same source into the target.
- `POST /api/github/issue-preview` takes `{ "url": "https://github.com/owner/repo/issues/42" }` and returns a filtered snapshot, local head and one-use preview ID (10 minutes, up to 32 previews per server).
- `POST /api/github/issue-task` takes `{ "previewId": "...", "confirm": true }`. The server rechecks the source and revision before and after creating the worktree. The UI passes the returned task ID, short prompt and single-use `issuePlanId` to `/api/chat` in Plan mode with optional `analyzeIssue: true`. The reference expires after two minutes and is scoped to the task. The Issue body and worker notes are supplied as temporary user context. The agent's own replies and actions still follow normal history rules.
- `POST /api/task-validation` with `{ "sessionId": "...", "mode": "baseline", "changeSetId": "..." }` uses paths from the pending review. It accepts no commands or caller-provided paths. Apply reuses its own validation for the comparison.
- `GET /api/sessions/<id>/pr-draft` downloads local Markdown for a linked Issue task with a readable diff.
- `GET /api/sessions/<id>/delivery-report` — download a bounded, task-scoped Markdown delivery checklist. It lists changed files, local validation facts, outstanding limitations, and explicitly marks checks that have not run; it does not attest to remote CI. Only existing isolated task sessions are eligible. When the session has CI repair lineage and a verification was run, the report includes a "Remote CI verification" section with the recorded verdict, PR, and head SHAs; it stays a point-in-time snapshot, not a live attestation.
- `POST /api/github/ci-diagnosis` — body `{ "url": "https://github.com/owner/repo/pull/42", "expectedSha": "<optional 40-hex SHA>" }`. Opt-in and loopback-only, reads PR checks, failed runs, and bounded/redacted failed-log excerpts; never reruns CI. A changed head returns stale evidence instead of logs. The PR panel rechecks the head before inserting evidence into a prompt.
- `POST /api/github/ci-repair` — body `{ "url": "...", "expectedSha": "<40-hex SHA>", "confirm": true }`. Requires an explicit UI confirmation, an accessible failing PR head, and the local checkout's `HEAD` to equal that exact remote commit. Rechecks the remote head after creating an isolated task worktree; a moved head aborts/cleans the new worktree. Creates only a task and a prepared local repair prompt, **not** an automatic fix, GitHub push, review/comment, or workflow rerun. Submit the prepared prompt in Plan mode, review and explicitly apply the proposed change, then inspect the task diff and run local task validation separately. Uncommitted changes in the base checkout are not copied into the isolated worktree. The server saves the task’s PR, failing commit and check states with the managed worktree. After a restart it rechecks the repository, worktree and branch before restoring the comparison. Failed logs are excluded.
- `POST /api/github/pr-list` — body `{ "url": "owner/repo or a GitHub repository/PR URL" }` or `{ "owner": "...", "repo": "..." }`. Opt-in and loopback-only; runs one `gh pr list` with `statusCheckRollup` and returns at most 25 open PRs with bounded titles, authors, branches, and per-PR check rollups (`passing | failing | pending | unknown | none`). Read-only; no per-PR fan-out.
- `GET /api/github/repair-lineage?sessionId=<task session>` — returns the recorded repair lineage for a task session (`prUrl`, `failedSha`, `branch`, `createdAt`, and the last verification if one ran); `404 no-lineage` when the session has none.
- `POST /api/github/repair-verify` — body `{ "sessionId": "<task session>" }`. Opt-in and loopback-only. Re-runs the read-only CI diagnosis at the PR's current head and compares it, via a pure before/after check-state diff, against the failing snapshot recorded when the repair task was created. Returns a verdict (`repaired | improved | unresolved | inconclusive`) with per-check before/after rows. It never reruns CI, pushes, or comments; the user still pushes the repaired branch and the verdict reflects whatever GitHub currently reports.
- `GET /api/schedules` / `GET /api/schedules/<id>/runs` — loopback-only snapshots of the schedule registry (≤64 definitions with next-run and last-run metadata) and of one schedule's bounded run history (≤20 records, ≤8KB each).
- `POST /api/schedules` — create a schedule; body `{ "title", "job": "ci-watch", "repo": "owner/repo", "kind": "interval" | "daily", "intervalMinutes"?: 15-10080, "timeOfDay"?: "HH:MM" }`. Capability-token gated; cadence validation is strict and there is no cron DSL.
- `POST /api/schedules/<id>` — partial update (`title`, `repo`, `intervalMinutes`, `timeOfDay`, `enabled`); switching cadence recomputes the next run from now. Capability-token gated.
- `POST /api/schedules/<id>/run` — manual, out-of-band run of one schedule regardless of `nextRunAt`; `409 already-running` while a previous run of the same schedule is still executing. Capability-token gated.
- `DELETE /api/schedules/<id>` — remove a schedule and its run history. Capability-token gated.
- `GET /api/sessions/<id>/export` — the session as a Markdown transcript
  (`text/markdown`, attachment filename `<id>.md`); `404` when unknown. It
  accepts the same `changeSetId`, `validationId`, and `status` filters, applies
  the same `96`-character evidence query filter cap, and adds metadata-only
  change-set evidence and evidence-retention summary sections.
  The fixed export response is capped at `1 MiB`; an oversized transcript
  returns `413` without echoing the transcript, path, or raw error.
- `GET /api/sessions/<id>/checkpoints` — returns `{ sessionId, checkpoints }`
  with bounded, metadata-only conversation anchors. Unknown sessions return
  `404` and an active chat, validation, cleanup, rollback, or checkpoint request
  returns `409`. The serialized response is capped at `512 KiB`; internal
  failures return a stable `500` without exposing filesystem details.
- `POST /api/sessions/<id>/checkpoint` — creates a metadata-only anchor for the
  selected session and returns `{ sessionId, checkpoint }`. It returns `409`
  while that session is already running, `404` for an unknown session, and
  `501` when checkpoint persistence is unavailable.
- `POST /api/sessions/<id>/checkpoint/rewind` — body
  `{ "checkpointId": "..." }`; truncates conversation history at the selected
  anchor and returns `{ sessionId, result }`. A normalized checkpoint ID may
  contain at most `128` characters; a longer ID returns `400`. This operation
  changes only conversation entries: it never rolls back workspace files,
  change sets, validation evidence, or applied-guard evidence. Unknown sessions
  return `404`, active sessions return `409`, missing or stale/cross-session
  checkpoints map to `409`, and unavailable rewind support returns `501`.
  Errors are reduced to a stable `conversation rewind failed` response.
- `POST /api/chat` — body: `{ "message": "..." }`. Responds with `text/event-stream`
  frames: `token`, `reasoning`, `tool`, `tool-progress`, `tool-result`, `turn`,
  `usage`, `approval-request`, `approval`, `validation`, `done`, `error`. A
  `tool-progress` frame carries `{ name, progress, total? }`; for one tool call it
  appears after `tool` and before `tool-result`. An `approval-request` frame
  carries `{ id, tool, reason, input }`; in `review-writes` mode it also carries
  `review` with the `changeSetId`, per-file hashes/diff, and addition/deletion
  totals. The matching `approval` frame preserves the decision and includes the
  same review. After a successful reviewed apply, a `validation` frame carries
  the complete validation DTO plus the session id, and arrives after the apply
  `tool-result`; its `status` is `passed`, `failed`, `skipped`, or `blocked`. A
  denial is also written back to the model as that tool's result.
- `POST /api/chat` takes an optional `sessionId` (unknown ids are created on
  first use). The fixed in-memory session registry holds at most `256` total
  sessions; a new unknown id after that returns `429` and does not start a run.
  A normalized `sessionId` may contain at most `96` characters; a longer
  request id returns `400` without starting a run or creating a registry entry.
  Existing sessions, including the default one, remain available. The `409`
  guard is per session: different sessions run concurrently while one session
  stays serialised.
- `POST /api/chat/cancel` — body `{ "sessionId": "..." }`. Aborts the run that
  is in flight in that session and answers `{ sessionId, cancelled: true }`;
  the aborted stream still closes with `done { "status": "aborted" }`.
  Cancelling an idle session is a no-op (`cancelled: false`) rather than an
  error, so the caller can repeat it safely.
- `POST /api/approval` — body `{ "id": "...", "decision": "allow" | "deny" }`
  answers an `approval-request` frame; unknown or already answered ids return
  `404`. The approval ID is capped at `96` characters; a longer ID returns
  `400` before looking up a pending approval.
- `POST /api/changesets/rollback` — body `{ "sessionId": "...",
  "changeSetId": "..." }`; guarded rollback of an applied reviewed change set.
  A successful response is the change-set result and durable evidence is then
  marked `rolled-back`. Unknown or expired ids return `404`; an in-flight session,
  postimage conflict, or already rolled-back set returns `409`; an unavailable
  rollback implementation returns `501`.
  A normalized `changeSetId` may contain at most `96` characters; a longer
  request ID returns `400` without calling rollback.
  A running rollback is tracked in the active session lifecycle: a concurrent
  rollback, deletion, or rename returns `409` and does not mutate the evidence
  or memory file.
  Undo loading is stale-safe: a new undo request aborts the previous undo
  request, and a response for a stale request or stale session does not update
  the UI.
- `POST /api/changesets/cleanup` — body `{ "sessionId": "...",
  "maxValidations": 3, "maxChangeSets": 10, "removeRolledBack": true }`; all
  fields except `sessionId` are optional. It changes only the selected session's
  memory metadata and returns removal counts, protected applied-guard counts,
  remaining counts, and `evidenceSummary`. Invalid JSON/limits return `400`, an
  unknown session returns `404`, an in-flight session returns `409`, and an
  unavailable cleanup implementation returns `501`. It never executes commands or
  reads/writes the working directory.
- `GET /api/sessions/<id>/evidence` — returns the selected session's versioned,
  metadata-only audit projection as JSON. It accepts the same `changeSetId`,
  `validationId`, and `status` filters as history/export plus optional
  rejection-only `maxValidations`, `maxChangeSets`, `maxFiles`, and `maxBytes`
  query values. Oversized evidence query filters return `400`. Limits are
  positive integers within the agent-core caps
  (10,000 validations, 10,000 change sets, 100,000 files, and 10 MiB /
  10,485,760 bytes); invalid values return `400`, while a complete snapshot
  over a requested limit returns `413` with `code`, `kind`, `limit`, and `actual`
  metadata and never a partial v1 snapshot. It returns `404` for an unknown
  session and never initializes a model, executes a command, or reads/writes the
  working directory. The projection excludes command inputs, output/error text,
  diffs, patches, file bytes, before-images, and the absolute working-directory
  path.
- `GET /api/sessions/<id>/evidence/preview` — returns a separate, fixed
  metadata-only preflight object with `schemaVersion`, `sessionId`, `generatedAt`,
  `validationCount`, `changeSetCount`, `fileCount`, and canonical UTF-8
  `serializedBytes` for the complete v1 projection. It accepts the standard
  `changeSetId`, `validationId`, and `status` filters, but rejects audit limit
  query values because limits apply only to the full `/evidence` export. The
  same `96`-character evidence query filter cap applies. It
  returns `404` for an unknown session and never initializes a model, enters the
  chat queue, executes a command, reads/writes the working directory, or exposes
  evidence content, paths, commands, output/errors, file bytes, before-images,
  pagination fields, or restore/Undo authority.
- `POST /api/changesets/validate` — body `{ "sessionId": "...",
  "changeSetId": "..." }`; explicitly reruns trusted validation for the
  applied change set without changing files. A successful response is the full
  validation DTO plus `sessionId`; unknown ids return `404`, a prepared,
  rolled-back, conflicting, or busy set returns `409`, and an unavailable
  rerunner returns `501`.
  A normalized `changeSetId` may contain at most `96` characters; a longer
  request ID returns `400` without calling validation rerun.
  Validation rerun loading is stale-safe: a new rerun request aborts the
  previous rerun request, and a response for a stale request or stale session
  does not update the UI.

## Interrupts

Disconnecting the client aborts the running agent: the abort signal is forwarded
to the model request and checked before each turn and each tool call. The
stream closes with a `done` frame carrying `{ "status": "aborted" }`.

The header's `Stop` button does the same thing without dropping the connection:
it calls `POST /api/chat/cancel`, the run unwinds through the same abort path,
and the status reads `aborted` instead of snapping back to `idle`. The button is
enabled only while a run is in flight.

A tool call that is already executing is cancelled too: the signal reaches the
executor, which kills the command (see `packages/executor`), or reaches a
configured MCP client, which sends `notifications/cancelled` to that server.
The aborted stream still emits its terminal `done { "status": "aborted" }` frame
and does not emit a late MCP `tool-result`.

## Validation

A reviewed filesystem apply is followed by a deterministic, allowlisted
validation plan derived from the changed paths. Package source changes run the
affected package's typecheck and test; Rust runtime changes run format, clippy,
and tests; documentation/configuration changes in a Git checkout run
`git diff --check` for the changed paths. Unknown-only or non-Git changes are
reported as `skipped`, and unsafe review paths are `blocked` before a command
runs. No model-provided shell string becomes a validation command.

The planner has three fixed policies: `fast` keeps the quickest relevant
checks (source typecheck, test-only package tests, or Rust fmt), `default`
keeps the changed-path checks above, and `strict` adds bounded workspace
`pnpm typecheck` and `pnpm test` checks when package or workspace configuration
changes are involved. Set `validation.policy` in `~/.dev-agent/config.json`,
`DEV_AGENT_VALIDATION_POLICY`, or the embedding `ChatSessionOptions`; only the
policy name is accepted, never custom commands, args, cwd, diffs, or check ids.

The browser renders `passed`, `failed`, `skipped`, and `blocked` results as a
validation card with the change-set id, check id, command summary, duration, and
reason. A failed validation explicitly means the apply succeeded but the check
failed; the already-applied bytes remain available to the guarded **Undo**
action. Each card also offers **Rerun validation** for an applied change set.
Rerun results are appended as separate evidence with a fresh attempt id and are
serialized with Undo. If Stop is pressed while a check is active, the current
validation is reported as `blocked` before the stream closes with `done { "status":
"aborted" }`.

Applied change-set evidence is persisted with the session in a minimal,
non-executable form. When a session is opened again, Desktop rechecks the
session/workdir binding, canonical paths, file kinds, existence, and postimage
hashes before restoring a read-only validation guard. A conflict becomes a
`blocked` validation and does not create, repair, overwrite, or roll back files.
Restored evidence supports explicit validation reruns but not **Undo**, because
the before-image is deliberately not persisted. Evidence is never added to the
model context, and its history/export summaries omit diffs, commands, and file
bytes. Session files from before this feature remain compatible and expose an
empty `changeSets` array.

## Sessions

The header has a session picker plus a `+` button for a new one. Switching
sessions reloads that transcript and restores any unfinished run for the
selected session without copying messages from another session. A run continues
in the background when the user switches away, and the picker shows its
running, waiting, complete, failed, or aborted state. With
`DEV_AGENT_MEMORY_FILE` set, every session shares that single file; leave it
unset to get one file per session.

The header also restores the session's accumulated token count (and its
estimated cost when the `pricing` config matches the current model) from the
`usage` stored with the session file, so a page reload no longer resets it.

The `Delete` button next to the picker removes the current session after a
confirmation and switches back to the default one.

The session rail also includes a client-side search field and status filter.
Search matches session ids without regard to letter case, and the status
filter can show idle, running, waiting, complete, failed, or aborted sessions.
The active session remains selectable while a filter is applied.

Each active turn also shows a localized runtime stage such as Thinking, Calling
a tool, Writing response, or Waiting for approval. These are safe lifecycle
signals derived from the existing stream and replay events; they do not expose
hidden model chain-of-thought.

The `Checkpoints` action opens a compact panel for the current session. It can
create an anchor at the current conversation length and list anchors with their
id, entry count, and creation time. Rewinding uses an explicit browser
confirmation and reloads the transcript only after the server confirms the
rewind. The operation is conversation-history-only.

The Runtime Inspector also has a `Trace` action for the same local session.
It shows bounded model/tool span timings and run status, but deliberately
excludes model content, tool arguments, tool output, workspace paths, and raw
errors.

The `Rename` button prompts for a new session id and moves the stored file; an id
that already exists is reported as a conflict instead of overwriting anything.

The `Download` button saves the current session as a Markdown file,
including structured validation and change-set evidence sections. The history
endpoint and export preserve both kinds of evidence without adding them to model
context; use `changeSetId`, `validationId`, and `status` query filters when a
focused view is needed.

## Approvals

With `DEV_AGENT_APPROVAL=ask`, a flagged tool call renders an Allow/Deny prompt
in the conversation and the run waits for the click. "Always allow" remembers
the command + subcommand key for the rest of the session, so `npm test` and
`npm test -- --watch` only ask once. Each session remembers at most `256`
short always-allow keys, and only keys of at most `512 bytes`; an oversized or
post-limit decision allows the current call but is not remembered. Existing
remembered keys stay automatic. The decision is echoed as an `approval`
frame, and a denial is written back to the model as the tool's result so it can
pick another path.

With `DEV_AGENT_APPROVAL=review-writes`, filesystem `write`, `edit`, `patch`,
and `mkdir` mutation calls are first converted into a read-only change set. The
chat shows the change-set id, file-level additions/deletions,
SHA-256 preimage/postimage metadata, and the real unified diff. Allow applies
that exact change set atomically; Deny, timeout, or client disconnect leaves the
workspace unchanged. Reviewed cards do not offer "Always allow". After a
successful Allow, the card offers **Undo**, which calls
`POST /api/changesets/rollback`; rollback is guarded by the postimage hash and
will report a conflict rather than overwrite an external edit.

## Tests

```bash
pnpm --filter @dev-agent/desktop run test
```
