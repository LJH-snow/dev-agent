import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeExplicitCommandArgs,
  parseExplicitCliCommand,
  validateCliArgs,
  validateExplicitCommandFlags,
} from "../dist/cli-args.js";

test("explicit CLI argument parsing and validation live in a directly testable module", () => {
  assert.deepEqual(parseExplicitCliCommand(["mcp", "status"]), { kind: "mcp", action: "status" });
  assert.deepEqual(normalizeExplicitCommandArgs(["--json", "review"]), ["review", "--json"]);
  assert.equal(validateCliArgs(["--version"]), undefined);
  assert.match(validateCliArgs(["--unknown"]) ?? "", /Unknown option/);
  assert.match(validateCliArgs(["--session", "--once", "hi"]) ?? "", /requires a value|missing/i);
  const init = parseExplicitCliCommand(["init"]);
  assert.ok(init);
  assert.equal(validateExplicitCommandFlags(init, ["init", "--json"]), undefined);
  assert.match(validateExplicitCommandFlags(init, ["init", "--approval", "ask"]) ?? "", /not supported/);
});
