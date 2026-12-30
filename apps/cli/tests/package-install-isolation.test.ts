import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cliRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test("package bundling completes before the CLI test runner starts", async () => {
  const manifest = JSON.parse(
    await readFile(join(cliRoot, "package.json"), "utf8")
  );
  const pretestScript = String(manifest.scripts?.pretest ?? "");
  const testScript = String(manifest.scripts?.test ?? "");

  assert.match(
    testScript,
    /&& node build-package\.mjs && node \.\.\/\.\.\/scripts\/app-test-runner\.mjs --dir tests-dist --preload \.\.\/\.\.\/scripts\/isolated-test-home\.mjs/
  );
  assert.equal(pretestScript, "rm -rf tests-dist");
});

test("in-suite package smoke does not start a nested workspace build", async () => {
  const source = await readFile(
    join(cliRoot, "tests", "package-install.test.ts"),
    "utf8"
  );

  assert.match(source, /execFileAsync\(process\.execPath, \[smokeScript, "--skip-build"\]/);
  assert.doesNotMatch(source, /execFileAsync\(process\.execPath, \[smokeScript\]/);
});

test("package smoke can reuse an explicit npm cache without sharing user configuration", async () => {
  const source = await readFile(join(cliRoot, "..", "..", "scripts", "cli-package-smoke.mjs"), "utf8");

  assert.match(source, /DEV_AGENT_PACKAGE_SMOKE_NPM_CACHE/);
  assert.match(source, /NPM_CONFIG_CACHE:\s*cacheDirectory/);
  assert.match(source, /HOME:\s*homeDirectory/);
  assert.match(source, /join\(stagingRoot, "npm-cache"\)/);
});
