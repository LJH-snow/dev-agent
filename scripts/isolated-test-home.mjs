// Preload before any application module can cache the user's configuration or storage paths.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";

if (isMainThread) {
  const home = mkdtempSync(join(tmpdir(), "dev-agent-suite-home-"));
  process.once("exit", () => rmSync(home, { recursive: true, force: true }));
  for (const key of Object.keys(process.env)) {
    if (key === "DEV_AGENT_PACKAGE_SMOKE_NPM_CACHE" || key === "DEV_AGENT_EVAL_ONLY") continue;
    if (/^(DEV_AGENT_|OPENAI_|ANTHROPIC_|GEMINI_|OLLAMA_)/u.test(key)
      || ["GH_TOKEN", "GITHUB_TOKEN", "GOOGLE_API_KEY"].includes(key)) delete process.env[key];
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  process.env.XDG_DATA_HOME = join(home, ".local", "share");
  process.env.XDG_STATE_HOME = join(home, ".local", "state");
}
