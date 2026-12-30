# Progress — overnight optimization 2026-12-31

Baseline commit: `7e2abe2`.

## Slice A — CLI session path/listing extraction
- Extracted `resolveRuntimePath`, `memoryFilePath`, `sessionDir` to `apps/cli/src/session-paths.ts`.
- Extracted `listSessions`, `collectSessionList`, session-list types/comparators/insertion helper to `apps/cli/src/session-list.ts`.
- Added direct unit tests in `apps/cli/tests/session-list-module.test.ts`.
- `apps/cli/src/index.ts`: 8241 → 8058 lines.
- Verification: `pnpm --filter @agent_cli/cli test` — 784 parallel + 80 serial tests passed (137 files).
- Residual risk: `listSessions` still prints directly; formatting behavior covered by existing CLI tests.
