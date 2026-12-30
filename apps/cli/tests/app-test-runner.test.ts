import assert from "node:assert/strict";
import test from "node:test";
import { partitionTestFiles, SERIAL_TEST_FILES } from "../../../scripts/app-test-runner.mjs";

test("app test runner partitions every test file into exactly one lane", () => {
  const files = [
    "/tmp/tests-dist/a.test.js",
    "/tmp/tests-dist/interactive.test.js",
    "/tmp/tests-dist/ink-app.test.js",
    "/tmp/tests-dist/chat-session-e2e.test.js",
    "/tmp/tests-dist/task-baseline.test.js",
    "/tmp/tests-dist/z.test.js",
  ];
  const { serial, parallel } = partitionTestFiles(files);
  assert.deepEqual(serial.map(file => file.split("/").at(-1)), [
    "chat-session-e2e.test.js",
    "ink-app.test.js",
    "interactive.test.js",
    "task-baseline.test.js",
  ]);
  assert.deepEqual(parallel.map(file => file.split("/").at(-1)), ["a.test.js", "z.test.js"]);
  assert.deepEqual([...serial, ...parallel].sort(), [...files].sort());
  assert.equal(new Set([...serial, ...parallel]).size, files.length);
  assert.ok(SERIAL_TEST_FILES.has("interactive.test.js"));
});
