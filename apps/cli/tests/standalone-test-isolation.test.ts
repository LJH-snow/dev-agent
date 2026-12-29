import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("a directly launched CLI integration test cannot write to an inherited session or user home", async t => {
  const home = await mkdtemp(join(tmpdir(), "dev-agent-cli-canary-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const memory = join(home, "personal-session.json");
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const file = fileURLToPath(new URL("./model-routing-cli.test." + extension, import.meta.url));
  const result = spawnSync(process.execPath, ["--test", file], {
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmpdir(), DEV_AGENT_MEMORY_FILE: memory },
    encoding: "utf8", timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(memory), false, "inherited memory path must not receive test prompts");
  assert.equal(existsSync(join(home, ".dev-agent")), false);
});
