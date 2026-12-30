# Task plan — overnight optimization 2026-12-31

Baseline: `7e2abe2` on `codex/desktop-cli-workbench`.

## Slices

### A. Split CLI session path/listing logic from `apps/cli/src/index.ts`
- Extract `resolveRuntimePath`, `memoryFilePath`, `sessionDir`, `listSessions` and session-list helpers/types into focused modules.
- No behavior/output/JSON/ordering/truncation/redaction changes.
- Add direct unit tests for extracted pure helpers/listing.
- Acceptance: CLI focused tests green, typecheck green, index line count drops.

### B. Further CLI startup/runtime loading optimization
- Measure baseline startup (`--version`, `--help`, `--preview-route`, module import).
- Lazy-load remaining heavy module chains where low risk (tools subpath exports/config imports).
- Keep package boundary and smoke test intact; record before/after timings.

### C. Test throughput and stability
- Add partition contract for `scripts/app-test-runner.mjs`.
- Replace safe blind waits with event barriers where possible without weakening assertions/timeouts.
- Validate CLI/Desktop suites, record timings, repeat parallel lane.

### D. Project-memory failure paths and concurrency
- Test grant-write failure atomicity for forget/setContext, stale lock races/symlinks/directories/corrupt locks.
- Harden implementation and add tests.

### E. Model routing/budget consistency
- Expand estimated-cost and BudgetRefusal tests; verify no history/fallback poisoning; check cancellation/timeout/unknown usage interactions.
- Update CLI README budget semantics if needed.

### F. Coding-eval and history integrity
- Integration test: BudgetRefusal makes startEvaluation failed, not completed, not routing evidence; saved failed report decodes.
- Audit report/history/JSON leakage and validation edges; fix real issues RED-first.

### G. Desktop new route/security boundary audit
- Review memory/routing/run/issue/baseline/validation routes for method/body/token/origin/header/error boundaries; fix reproducible issues with tests.

### H. New feature (bounded)
- Choose one: project-memory edit/update with re-consent, or eval category/model aggregate summary, or other bounded roadmap feature.
- Design in plan, RED tests, CLI/Desktop parity where applicable, docs.

### I. Docs, roadmap, final verification
- Update architecture/READMEs/CHANGELOG as needed, keep roadmap numbering sequential.
- Run full pnpm verify, git diff --check, scoped status, update progress/findings.

## Explicit exclusions
No npm publish, GitHub Release/tag, key ceremony, Windows backend, real provider calls, `.mimosa`/`.zcode` staging.

## Continuation round (after final verify)

### J. Extract CLI argument parser/validator from index.ts
- Move `PREVIEW_EXCLUSIVE_FLAGS`, `CLI_FLAGS`, explicit command parsing, flag validation, A2A port/executor preference parsing, and `validateCliArgs` into `apps/cli/src/cli-args.ts`.
- Preserve re-export of `validateCliArgs` and add direct module tests.
- Acceptance: CLI arg tests and full CLI package tests pass; index shrinks further.

### K. Coding evaluation category/model aggregate summary feature
- Add pure per-model/per-category summary over validated eval runs and include it in CLI human output without changing stored report fields or routing decisions.
- Add unit + CLI tests and docs.

### L. Final docs and verification
- Update architecture/changelog/roadmap/ledger, run final `pnpm verify`, scoped commit/push.
