import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Files with real-time waits, PTY scripts or nested workspace commands keep
// their dedicated sequential lane. Everything else is isolated per file via
// the preloaded test home and can run with bounded parallelism.
export const SERIAL_TEST_FILES = new Set([
  "chat-session-e2e.test.js",
  "ink-app.test.js",
  "interactive.test.js",
  "task-baseline.test.js",
]);

/** Deterministic exhaustive partition: every test file belongs to exactly one lane. */
export function partitionTestFiles(files) {
  const sorted = [...files].sort();
  return {
    serial: sorted.filter((file) => SERIAL_TEST_FILES.has(basename(file))),
    parallel: sorted.filter((file) => !SERIAL_TEST_FILES.has(basename(file))),
  };
}

function parseArgs(argv) {
  let directory;
  let preload;
  let requestedConcurrency;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") {
      directory = argv[++index];
    } else if (arg === "--preload") {
      preload = argv[++index];
    } else if (arg === "--concurrency") {
      requestedConcurrency = Number.parseInt(argv[++index] ?? "", 10);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  if (!directory || !preload) {
    throw new Error("usage: app-test-runner.mjs --dir <tests-dist> --preload <file> [--concurrency N]");
  }
  return { directory, preload, requestedConcurrency };
}

const children = new Set();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    for (const child of children) {
      child.kill(signal);
    }
  });
}

function runLane(name, args) {
  return new Promise((resolveExit) => {
    const child = spawn(process.execPath, args, {
      stdio: "inherit",
      env: process.env,
      shell: false,
    });
    children.add(child);
    child.once("error", (error) => {
      children.delete(child);
      console.error(`[test] ${name} lane could not start: ${error.message}`);
      resolveExit(1);
    });
    child.once("exit", (code, signal) => {
      children.delete(child);
      resolveExit(code ?? (signal ? 128 : 1));
    });
  });
}

async function main() {
  const { directory, preload, requestedConcurrency } = parseArgs(process.argv.slice(2));
  const testDirectory = resolve(directory);
  const preloadPath = resolve(preload);
  const files = (await readdir(testDirectory))
    .filter((name) => name.endsWith(".test.js"))
    .sort()
    .map((name) => join(testDirectory, name));
  if (files.length === 0) {
    throw new Error(`no compiled test files found in ${testDirectory}`);
  }

  const { serial, parallel } = partitionTestFiles(files);
  const envConcurrency = Number.parseInt(process.env.DEV_AGENT_TEST_CONCURRENCY ?? "", 10);
  const requested = Number.isFinite(requestedConcurrency) && requestedConcurrency > 0
    ? requestedConcurrency
    : envConcurrency;
  const defaultConcurrency = Math.min(4, Math.max(1, availableParallelism() - 1));
  const concurrency = Number.isFinite(requested) && requested > 0
    ? Math.min(8, Math.floor(requested))
    : defaultConcurrency;

  console.error(
    `[test] ${files.length} files: ${serial.length} serial, ${parallel.length} parallel (concurrency ${concurrency})`
  );

  const lanes = [];
  if (serial.length > 0) {
    lanes.push(
      runLane("serial", [
        "--test",
        "--test-concurrency=1",
        "--import",
        preloadPath,
        ...serial,
      ])
    );
  }
  if (parallel.length > 0) {
    lanes.push(
      runLane("parallel", [
        "--test",
        `--test-concurrency=${concurrency}`,
        "--import",
        preloadPath,
        ...parallel,
      ])
    );
  }

  const exitCodes = await Promise.all(lanes);
  const failed = exitCodes.find((code) => code !== 0);
  if (failed !== undefined) {
    process.exitCode = failed || 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
