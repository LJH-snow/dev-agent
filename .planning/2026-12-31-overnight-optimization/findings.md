# Findings / deferred items


- Core packages (`@dev-agent/agent-core`, `@dev-agent/model`, `@dev-agent/executor`) remain eagerly loaded by CLI startup because their types/helpers are shared across most commands; further startup work would need broader lazy provider construction.
- `listSessions` still prints directly to `console.log`; formatting remains covered by existing CLI end-to-end tests rather than a pure formatter seam.
- Some older Desktop JSON routes retain their pre-existing header conventions; newly audited routes now include no-store/nosniff where touched.
- Stale-lock recovery uses a short-lived `.reaper` file; if a process crashes exactly while holding a fresh reaper, takeover waits until the 10s reaper TTL and then safely recovers.
- No npm publication, GitHub release/tag, key ceremony, or Windows backend work was performed (explicitly excluded).
