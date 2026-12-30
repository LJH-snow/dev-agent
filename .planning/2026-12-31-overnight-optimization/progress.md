# Progress — overnight optimization 2026-12-31

Baseline commit: `7e2abe2`.

## Slice A — CLI session path/listing extraction
- Extracted `resolveRuntimePath`, `memoryFilePath`, `sessionDir` to `apps/cli/src/session-paths.ts`.
- Extracted `listSessions`, `collectSessionList`, session-list types/comparators/insertion helper to `apps/cli/src/session-list.ts`.
- Added direct unit tests in `apps/cli/tests/session-list-module.test.ts`.
- `apps/cli/src/index.ts`: 8241 → 8058 lines.
- Verification: `pnpm --filter @agent_cli/cli test` — 784 parallel + 80 serial tests passed (137 files).
- Residual risk: `listSessions` still prints directly; formatting behavior covered by existing CLI tests.

## Slice B — CLI startup/runtime loading optimization
- Baseline before B: index import ~115ms, `--version` ~0.16s, config import ~59ms, tools root ~59ms.
- Added `@dev-agent/tools` subpath exports and split zero-dependency `validation-policy.ts` from `validation-plan.ts`; config now imports `@dev-agent/tools/validation-policy`.
- Updated CLI/ACP/A2A/workflow imports to lightweight tools subpaths; lazily import default tools, validation runner/plan, ACP server, workflow command and doctor modules at their command paths.
- After: index import ~77–80ms, `--version` ~0.12s, config import ~4ms.
- Verification: tools tests 166/166; focused CLI tests 35/35; full CLI package test 785 parallel + 80 serial passed (138 files).
- Residual risk: core packages (`agent-core`, `model`, `executor`) remain eagerly loaded because the CLI shares their types/helpers across most commands.

## Slice C — test throughput and stability
- `scripts/app-test-runner.mjs`: exported `SERIAL_TEST_FILES` / `partitionTestFiles` with deterministic exhaustive partition, added `DEV_AGENT_TEST_CONCURRENCY` override (clamped 1–8), and guarded main execution for import-based contract tests.
- Added `apps/cli/tests/app-test-runner.test.ts` verifying every file lands in exactly one lane.
- Replaced Ctrl-C test's blind 600ms sleep with an event barrier on the hanging provider receiving the request; kept the same 3s exit bound and <2s assertion.
- Shortened the tool-timeout-cancel fixture from a 3s sleep + 3.5s wait to 1s sleep + 1.3s wait while keeping the same killed-process marker assertion.
- Verification: CLI package test 786 parallel + 80 serial passed (139 files); agent-core tool-timeout-cancel 4/4 passed.

## Slice D — project memory failure paths and concurrency
- Serialized stale-lock recovery through a short-lived `.reaper` file with stale-reaper cleanup; fresh reapers protect an in-progress takeover, stale reapers are recovered, and symlink/directory lock paths are never followed or removed.
- Added tests for stale-lock race across concurrent writer processes (previously reproduced a lost update: 3/4 records), fresh/stale reaper behavior, symlink/directory locks, and grant-write failures preserving notes/context state for forget/setContext.
- Verification: `packages/agent-core` project-memory tests 21/21 passed.

## Slice E — model routing and budget consistency
- Changed routing-tier pricing/estimated-cost refusals in `AdaptiveModelProvider.eligible` to `BudgetRefusal`.
- Added tests for BudgetRefusal identity on unpriced/over-ceiling tiers, allowed priced default/explicit/fallback calls, and time-budget refusals not poisoning routing history.
- Documented default/explicit/fallback estimated cost checks and budget-error semantics in `apps/cli/README.md`.
- Verification: model package 127/127 tests passed.

## Slice F — coding evaluation and history integrity
- Added regression test that a mid-run `BudgetRefusal` in `startEvaluation` persists a `failed` run, keeps only completed cases, and is ignored by `projectEvaluationReader`.
- Documented that local budget refusals stop runs as failed and are never routing evidence in `evals/README.md`.
- Verification: Desktop coding-eval tests 21/21 passed.

## Slice G — Desktop route/security boundary audit
- Added `x-content-type-options: nosniff` and no-store coverage to JSON body overflow (413), GitHub Issue preview/task responses, and CI repair error responses.
- Switched Desktop `task-baseline` to the `@dev-agent/tools/validation-runner` subpath to avoid loading the full tool registry root.
- Added header assertions in `issue-workflow.test.ts` and `server.test.ts`.
- Verification: Desktop package tests 592 parallel + 27 serial passed (85 files).
- Residual risk: older non-new Desktop routes still use their existing header conventions; no public JSON field semantics changed.

## Slice H — project memory editing (new feature)
- `ProjectMemoryStore.update(id, input, expected?)`: preserves id/createdAt, updates updatedAt, validates safe/duplicate content, rejects stale revisions, and resets recall unless `contextEnabled: true` explicitly reconfirms it for the new text.
- CLI: added `:memory edit <id> [--context] [--source ...] [--confidence ...] [--category ...] <note>` parsing/confirmation/execution with stale-review rejection.
- Desktop: `/api/project-memory` supports `action: "edit"` with revision/confirmation/recall validation; Inspector row gains an Edit action that loads the saved note, requires fresh recall consent, and submits the reviewed revision.
- Updated CLI/Desktop/root READMEs, Chinese README, architecture notes and i18n strings.
- Verification: agent-core project-memory 22/22; CLI project-memory 7/7; Desktop project-intelligence + project-controls-ui 27/27; CLI package test and Desktop package test all passed; documentation contract 61/61.

## Slice I — docs, roadmap and final verification
- Updated README Roadmap item 83, `docs/CHANGELOG.md`, and `findings.md` residual items.
- Final verification: `pnpm verify` — all 17 gate steps passed in ~160s; `git diff --check` clean; scoped status contains only this round's files.
- All commits pushed to `codex/desktop-cli-workbench`: `ce9e86e`, `9a75def`, `7bc854e`, `27f20d0`, `8a801f1`, `90b92aa`, `9afc5c2`, `171c2a2`, plus this docs/ledger commit.

## Continuation Slice J — CLI argument module extraction
- Moved `PREVIEW_EXCLUSIVE_FLAGS`, `CLI_FLAGS`, explicit CLI command parser, flag validation helpers, A2A port/executor preference parsers and `validateCliArgs` to `apps/cli/src/cli-args.ts`.
- Preserved `validateCliArgs` re-export from `index.ts`; added direct tests in `apps/cli/tests/cli-args-module.test.ts`.
- `apps/cli/src/index.ts`: 8058 → 7628 lines (this continuation; 8241 at round start).
- Verification: focused CLI arg tests 24/24; full CLI package test passed (140 files, 788 parallel + 80 serial).

## Continuation Slice K — coding evaluation category/model aggregate summary
- Added `apps/desktop/src/evaluation-summary.ts`: per-model/per-category totals, passed/first-pass/failed/unjudged/regressions/attempts/duration/tokens/unknown usage, plus comparison deltas (improved/regressed/unchanged/unjudged) aligned by model and case order.
- `compareCodingRuns` now exposes additive `categories` on comparable results without changing stored `EvalRun` fields or routing evidence rules; internal model ids are not exposed.
- CLI human run summaries and `--compare` output now print category breakdown lines; JSON comparison gains additive `categories`.
- Added unit tests for summary/formatting/comparison and CLI human output assertions; updated `evals/README.md`.
- Verification: Desktop package tests passed (86 files, 596 parallel + 27 serial); focused CLI coding-eval tests 3/3.

## Continuation Slice L — final docs and verification
- Updated Roadmap item 84 and CHANGELOG continuation entry.
- Final verification: `pnpm verify` — all 17 gate steps passed in ~135s; `git diff --check` clean; scoped status contains only this round's files.
- Pushed continuation commits: `321058d`, `8717881`, plus this docs/ledger commit.
