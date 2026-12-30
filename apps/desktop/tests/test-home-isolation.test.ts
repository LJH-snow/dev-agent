import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const preload = join(repo, "scripts", "isolated-test-home.mjs");

test("CLI and Desktop test commands isolate the home directory before loading application modules", async () => {
  const runner = await readFile(join(repo, "scripts", "app-test-runner.mjs"), "utf8");
  assert.match(runner, /"--import",\s*preloadPath/);
  for (const project of ["cli", "desktop"]) {
    const pkg = JSON.parse(await readFile(join(repo, "apps", project, "package.json"), "utf8"));
    assert.match(
      pkg.scripts.test,
      /node \.\.\/\.\.\/scripts\/app-test-runner\.mjs --dir tests-dist --preload \.\.\/\.\.\/scripts\/isolated-test-home\.mjs/
    );
  }
});

test("test setup hides inherited credentials, services and persistence paths, then removes only its own home", async t => {
  const home = await mkdtemp(join(tmpdir(), "dev-agent-canary-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".dev-agent"));
  const configFile = join(home, ".dev-agent", "config.json");
  const settings = JSON.stringify({ mcpServers: [{ name: "do-not-load" }], defaultModel: "personal" });
  await writeFile(configFile, settings);
  const probe = [
    'import {homedir} from "node:os";',
    'import {existsSync} from "node:fs";',
    'import {join} from "node:path";',
    'console.log(JSON.stringify({home:homedir(),userProfile:process.env.USERPROFILE,',
    'config:existsSync(join(homedir(),".dev-agent","config.json")),',
    'inherited:Object.keys(process.env).filter(key=>/^(?:DEV_AGENT_|OPENAI_|OLLAMA_)/.test(key))}));',
  ].join("");
  const value = JSON.parse(execFileSync(process.execPath, ["--import", preload, "--input-type=module", "-e", probe], {
    encoding: "utf8",
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, TMPDIR: tmpdir(),
      DEV_AGENT_PROJECT_MEMORY_FILE: configFile, DEV_AGENT_EXECUTION_HISTORY_FILE: configFile,
      DEV_AGENT_MCP_SERVERS: "forbidden", DEV_AGENT_MODEL: "private",
      OPENAI_API_KEY: "private", OLLAMA_BASE_URL: "http://127.0.0.1:1" },
  }));
  assert.notEqual(value.home, home);
  assert.equal(value.userProfile, value.home);
  assert.equal(value.config, false);
  assert.deepEqual(value.inherited, []);
  assert.equal(existsSync(value.home), false);
  assert.equal(await readFile(configFile, "utf8"), settings);
});

test("running a desktop integration file directly never starts a personal MCP service", async t => {
  const home = await mkdtemp(join(tmpdir(), "dev-agent-standalone-canary-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, ".dev-agent");
  const marker = join(home, "unexpected-launch");
  const settings = JSON.stringify({ mcpServers: [{
    name: "personal", command: process.execPath,
    args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'started')", marker],
  }] });
  await mkdir(path);
  await writeFile(join(path, "config.json"), settings);
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const file = fileURLToPath(new URL("./prompt-composition.test." + extension, import.meta.url));
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmpdir() };
  const result = spawnSync(process.execPath, ["--test", file], { env, timeout: 15_000, encoding: "utf8" });
  assert.equal(existsSync(marker), false, "the test must bypass the simulated personal service");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(await readFile(join(path, "config.json"), "utf8"), settings);
});
