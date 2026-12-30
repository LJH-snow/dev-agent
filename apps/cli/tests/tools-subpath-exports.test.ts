import assert from "node:assert/strict";
import test from "node:test";

test("lightweight tools subpaths expose validation, sandbox and filesystem helpers", async () => {
  const policy = await import("@dev-agent/tools/validation-policy");
  const sandbox = await import("@dev-agent/tools/sandbox-profile");
  const filesystem = await import("@dev-agent/tools/filesystem");
  assert.equal(typeof policy.resolveValidationPolicy, "function");
  assert.equal(typeof policy.parseValidationPolicy, "function");
  assert.equal(typeof sandbox.createBuiltInToolSandboxProfile, "function");
  assert.equal(typeof sandbox.expandBuiltInToolSandboxProfile, "function");
  assert.equal(typeof filesystem.FilesystemTool, "function");
});
