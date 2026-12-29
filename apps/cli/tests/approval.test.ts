import "../../../scripts/isolated-test-home.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliPath = join(__dirname, "..", "dist", "index.js");
const OPEN_INPUT_EXIT_TIMEOUT_MS = 5_000;

/** Stub provider: a tool call on the first request, a final answer afterwards. */
async function startStubProvider(toolInput) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const isFirst = requests.length === 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: isFirst
                ? {
                    content: "",
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: {
                          name: "shell",
                          arguments: JSON.stringify(toolInput),
                        },
                      },
                    ],
                  }
                : { content: "done" },
            },
          ],
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as any;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function runCli(args, env, input = undefined): Promise<any> {
  return new Promise((resolve) => {
    const child = spawn("node", [cliPath, ...args], {
      env: { DEV_AGENT_MCP_SERVERS: "[]", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    if (Array.isArray(input)) {
      void (async () => {
        for (const chunk of input) {
          child.stdin.write(chunk);
          await new Promise((resume) => setTimeout(resume, 10));
        }
        child.stdin.end();
      })();
    } else {
      child.stdin.end(input);
    }
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function runCliWithOpenInput(args, env, input): Promise<any> {
  return new Promise((resolve) => {
    const child = spawn("node", [cliPath, ...args], {
      env: { DEV_AGENT_MCP_SERVERS: "[]", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout>;
    const finish = (result): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
    };
    timeout = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.kill("SIGTERM");
      const killTimeout = setTimeout(() => {
        finish({ code: null, stdout, stderr, timedOut: true });
      }, 500);
      child.once("close", (code) => {
        clearTimeout(killTimeout);
        finish({ code, stdout, stderr, timedOut: true });
      });
    }, OPEN_INPUT_EXIT_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.write(input);
    child.on("close", (code) => {
      finish({ code, stdout, stderr, timedOut });
    });
  });
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "dev-agent-approval-"));
  const target = join(dir, "target.txt");
  await writeFile(target, "keep\n", "utf8");
  await chmod(target, 0o644);
  return { dir, target };
}

async function modeOf(path) {
  return (await stat(path)).mode & 0o777;
}

test("--approval deny-dangerous blocks a dangerous command and tells the model", async () => {
  const { dir, target } = await setup();
  const provider = await startStubProvider({ command: "chmod", args: ["777", target] });
  try {
    const result = await runCli(
      ["--once", "run it", "--no-stream", "--approval", "deny-dangerous"],
      {
        ...process.env,
        DEV_AGENT_MODEL_PROVIDER: "openai",
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: provider.baseUrl,
        DEV_AGENT_MEMORY_FILE: join(dir, "session.json"),
      }
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /\[denied\] shell/);
    assert.notEqual(await modeOf(target), 0o777, "the denied command must not run");

    const second = provider.requests[1];
    assert.ok(second, "the loop should have continued after the denial");
    const contents = second.messages.map((message) => String(message.content ?? ""));
    assert.ok(
      contents.some((content) => content.includes("[denied by policy]")),
      "the model should see the denial"
    );
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("--approval ask denies the command when the answer is not y", async () => {
  const { dir, target } = await setup();
  const provider = await startStubProvider({ command: "chmod", args: ["777", target] });
  try {
    const result = await runCli(
      ["--once", "run it", "--no-stream", "--approval", "ask"],
      {
        ...process.env,
        DEV_AGENT_MODEL_PROVIDER: "openai",
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: provider.baseUrl,
        DEV_AGENT_MEMORY_FILE: join(dir, "session.json"),
      },
      "n\n"
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Run shell anyway\?/);
    assert.notEqual(await modeOf(target), 0o777);
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("--approval ask runs the command when the answer starts with y", async () => {
  const { dir, target } = await setup();
  const provider = await startStubProvider({ command: "chmod", args: ["777", target] });
  try {
    const result = await runCli(
      ["--once", "run it", "--no-stream", "--approval", "ask"],
      {
        ...process.env,
        DEV_AGENT_MODEL_PROVIDER: "openai",
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: provider.baseUrl,
        DEV_AGENT_MEMORY_FILE: join(dir, "session.json"),
      },
      "y\n"
    );

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await modeOf(target), 0o777, "the approved command should have run");
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("--approval ask accepts a split UTF-8 response below the byte limit", async () => {
  const { dir, target } = await setup();
  const provider = await startStubProvider({ command: "chmod", args: ["777", target] });
  try {
    const bytes = Buffer.from(`y${"é".repeat(2_047)}`, "utf8");
    assert.equal(bytes.byteLength, 4 * 1024 - 1);
    const result = await runCli(
      ["--once", "run it", "--no-stream", "--approval", "ask"],
      {
        ...process.env,
        DEV_AGENT_MODEL_PROVIDER: "openai",
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: provider.baseUrl,
        DEV_AGENT_MEMORY_FILE: join(dir, "session.json"),
      },
      [bytes.subarray(0, -1), bytes.subarray(-1)]
    );

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await modeOf(target), 0o777, "a valid response below the limit should run");
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("--approval ask accepts exactly the byte limit", async () => {
  const { dir, target } = await setup();
  const provider = await startStubProvider({ command: "chmod", args: ["777", target] });
  try {
    const input = `y${"x".repeat(4 * 1024 - 1)}`;
    assert.equal(Buffer.byteLength(input, "utf8"), 4 * 1024);
    const result = await runCli(
      ["--once", "run it", "--no-stream", "--approval", "ask"],
      {
        ...process.env,
        DEV_AGENT_MODEL_PROVIDER: "openai",
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: provider.baseUrl,
        DEV_AGENT_MEMORY_FILE: join(dir, "session.json"),
      },
      input
    );

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await modeOf(target), 0o777, "the exact limit should still be accepted");
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("--approval ask denies pre-newline input over the byte limit", async (t) => {
  const inputs = [
    ["ASCII", `y${"x".repeat(4 * 1024)}`],
    ["UTF-8", `y${"é".repeat(2_048)}`],
  ] as const;

  for (const [label, input] of inputs) {
    await t.test(label, async () => {
      const { dir, target } = await setup();
      const provider = await startStubProvider({ command: "chmod", args: ["777", target] });
      try {
        const result = await runCli(
          ["--once", "run it", "--no-stream", "--approval", "ask"],
          {
            ...process.env,
            DEV_AGENT_MODEL_PROVIDER: "openai",
            OPENAI_API_KEY: "test-key",
            OPENAI_BASE_URL: provider.baseUrl,
            DEV_AGENT_MEMORY_FILE: join(dir, "session.json"),
          },
          input
        );

        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /\[denied\] shell/);
        assert.doesNotMatch(result.stderr, new RegExp(input.slice(0, 32)));
        assert.notEqual(await modeOf(target), 0o777, "the oversized approval must not run");
      } finally {
        await provider.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

test("--approval ask closes a non-tty input after overflow without EOF", async () => {
  const { dir, target } = await setup();
  const provider = await startStubProvider({ command: "chmod", args: ["777", target] });
  try {
    const result = await runCliWithOpenInput(
      ["--once", "run it", "--no-stream", "--approval", "ask"],
      {
        ...process.env,
        DEV_AGENT_MODEL_PROVIDER: "openai",
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: provider.baseUrl,
        DEV_AGENT_MEMORY_FILE: join(dir, "session.json"),
      },
      `y${"x".repeat(4 * 1024)}`
    );

    assert.equal(result.timedOut, false, "overflow must not leave the one-shot CLI hanging");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /\[denied\] shell/);
    assert.notEqual(await modeOf(target), 0o777);
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function writeConfig(dir, config) {
  const configDir = join(dir, ".dev-agent");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "config.json"), JSON.stringify(config), "utf8");
}

test("the config file can allowlist a command that would otherwise be denied", async () => {
  const { dir, target } = await setup();
  await writeConfig(dir, { approval: { allow: ["chmod 777"] } });
  const provider = await startStubProvider({ command: "chmod", args: ["777", target] });
  try {
    const result = await runCli(
      ["--once", "run it", "--no-stream", "--approval", "deny-dangerous"],
      {
        ...process.env,
        HOME: dir,
        DEV_AGENT_MODEL_PROVIDER: "openai",
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: provider.baseUrl,
        DEV_AGENT_MEMORY_FILE: join(dir, "session.json"),
      }
    );

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await modeOf(target), 0o777, "the allowlisted command should run");
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the config file can add a dangerous pattern", async () => {
  const { dir } = await setup();
  await writeConfig(dir, { approval: { deny: ["\\bdeploy\\b"] } });
  const provider = await startStubProvider({ command: "deploy", args: ["prod"] });
  try {
    const result = await runCli(
      ["--once", "run it", "--no-stream", "--approval", "deny-dangerous"],
      {
        ...process.env,
        HOME: dir,
        DEV_AGENT_MODEL_PROVIDER: "openai",
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: provider.baseUrl,
        DEV_AGENT_MEMORY_FILE: join(dir, "session.json"),
      }
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /\[denied\] shell/);
    const second = provider.requests[1];
    const contents = second.messages.map((message) => String(message.content ?? ""));
    assert.ok(contents.some((content) => content.includes("custom pattern 1")));
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("--approval ask remembers 'always allow' for the rest of the session", async () => {
  const { dir, target } = await setup();
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push(JSON.parse(body));
      const isToolTurn = requests.length <= 2;
      const args = requests.length === 1 ? ["777", target] : ["-R", "777", target];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: isToolTurn
                ? {
                    content: "",
                    tool_calls: [
                      {
                        id: `call_${requests.length}`,
                        type: "function",
                        function: {
                          name: "shell",
                          arguments: JSON.stringify({
                            command: "chmod",
                            args,
                          }),
                        },
                      },
                    ],
                  }
                : { content: "done" },
            },
          ],
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as any;

  try {
    const result = await runCli(
      ["--once", "run it", "--no-stream", "--approval", "ask"],
      {
        ...process.env,
        HOME: dir,
        DEV_AGENT_MODEL_PROVIDER: "openai",
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
        DEV_AGENT_MEMORY_FILE: join(dir, "session.json"),
      },
      "a\n"
    );

    assert.equal(result.code, 0, result.stderr);
    const prompts = result.stderr.split("Run shell anyway? [y/N/a]").length - 1;
    assert.equal(prompts, 1, "the same command must not be asked twice");
    assert.equal(requests.length, 3, "two tool turns plus the final answer");
    assert.equal(await modeOf(target), 0o777);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
