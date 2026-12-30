import assert from "node:assert/strict";
import test from "node:test";
import { StreamingRun } from "../dist/streaming-run.js";
import { TuiSessionModel } from "../dist/tui-session.js";

test("streaming run tracks turn state, cards and timings without rich output", () => {
  const session = new TuiSessionModel();
  const run = new StreamingRun({ enabled: true, richUi: false, session });
  run.begin();
  assert.equal(run.state(), "thinking");
  const approvalId = run.approvalRequested("shell", "run tests");
  run.approvalResolved("shell", "denied", "run tests");
  run.validationResult("passed", "checks ok");
  const timing = run.finish("ready", { promptTokens: 1, completionTokens: 2, totalTokens: 3 });
  assert.ok(timing.totalMs >= 0);
  assert.equal(timing.firstTokenMs, undefined);
  assert.equal(run.state(), "ready");
  assert.equal(run.isEnabled(), true);
  assert.equal(run.isRichUi(), false);
  assert.equal(run.hasStreamed(), false);
  const cards = session.snapshot().cards;
  assert.ok(cards.some(card => card.id === approvalId && card.kind === "approval"));
  assert.ok(cards.some(card => card.kind === "validation" && card.status === "passed"));
  run.cleanup();
});
