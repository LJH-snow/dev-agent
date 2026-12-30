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
