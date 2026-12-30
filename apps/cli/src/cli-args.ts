import type { McpConfigAction } from "./mcp-config-command.js";
import type { McpCommandAction } from "./mcp-command.js";
import type { ExecutorPreference } from "./runtime-selection.js";

/** Flags that would turn a preview invocation into another operation. */
const PREVIEW_EXCLUSIVE_FLAGS = [
  "--version",
  "-v",
  "--tools",
  "--metadata",
  "--session-list",
  "--cleanup-evidence",
  "--export-evidence",
  "--doctor",
  "--check-update",
  "--mcp-server",
  "--acp",
  "--a2a",
  "--reset-memory",
  "--compact",
  "--session-delete",
  "--session-rename",
  "--index",
  "--exclude",
  "--rust-executor",
  "--check-rust",
  "--approval",
  "--once",
] as const;

/**
 * How many values each flag consumes.
 *
 * The CLI parses with `indexOf`, so anything it does not recognise used to be
 * ignored silently: `--nope` fell through to interactive mode, `--once --json`
 * sent the literal string `--json` to the model, and `--session --once hi`
 * consumed `--once` as the session id (creating `once.json` on disk). This
 * table is what lets the validator below turn those into errors.
 */
const CLI_FLAGS: Readonly<Record<string, "none" | "one" | "two" | "optional">> = {
  "--version": "none",
  "-v": "none",
  "--help": "none",
  "-h": "none",
  "--tools": "none",
  "--metadata": "none",
  "--session-list": "none",
  "--cleanup-evidence": "none",
  "--export-evidence": "none",
  "--preview-evidence": "none",
  "--change-set-id": "one",
  "--validation-id": "one",
  "--status": "one",
  "--remove-rolled-back": "none",
  "--max-validations": "one",
  "--max-change-sets": "one",
  "--audit-max-validations": "one",
  "--audit-max-change-sets": "one",
  "--audit-max-files": "one",
  "--audit-max-bytes": "one",
  "--doctor": "none",
  "--check-update": "none",
  "--mcp-server": "none",
  "--acp": "none",
  "--a2a": "none",
  "--host": "one",
  "--port": "one",
  "--reset-memory": "none",
  "--no-stream": "none",
  "--json": "none",
  "--once": "one",
  "--preview-route": "one",
  "--session": "one",
  "--resume": "one",
  "--session-delete": "one",
  "--index": "one",
  "--index-file": "one",
  "--exclude": "one",
  "--cwd": "one",
  "--config": "one",
  "--name": "one",
  "--command": "one",
  "--arg": "one",
  "--env": "one",
  "--timeout-ms": "one",
  "--template": "one",
  "--project-state": "none",
  "--rust-executor": "one",
  "--executor": "one",
  "--runtime-version": "one",
  "--runtime-release": "one",
  "--runtime-dir": "one",
  "--target": "one",
  "--provider": "one",
  "--model": "one",
  "--profile": "one",
  "--alias": "one",
  "--max-turns": "one",
  "--max-tokens": "one",
  "--max-duration-ms": "one",
  "--max-output-chars": "one",
  "--base": "one",
  "--head": "one",
  "--changes-file": "one",
  "--plan-file": "one",
  "--non-interactive": "none",
  "--event-stream": "none",
  "--approval": "one",
  "--session-rename": "two",
  "--compact": "optional",
  "--check-rust": "optional",
  "--gitignore": "none",
  "--dry-run": "none",
  "--confirm": "none",
};

/**
 * Rejects arguments the flag table does not account for, plus values that look
 * like another flag. Returns a message to print, or undefined when the command
 * line is well formed.
 */
export type ExplicitCliCommand =
  | { readonly kind: "init" }
  | { readonly kind: "setup" }
  | { readonly kind: "config"; readonly action: "validate" | "show" }
  | { readonly kind: "runtime"; readonly action: "status" | "install" | "path" | "remove" }
  | { readonly kind: "workflow"; readonly action: "review" | "plan" | "apply" }
  | { readonly kind: "provider"; readonly resource: "providers" | "models"; readonly action: "list" | "status" | "test" | "current" }
  | {
      readonly kind: "mcp";
      readonly action: McpCommandAction | McpConfigAction | "templates";
    }
  | { readonly kind: "index"; readonly action: "status" | "refresh" | "clear" };

function parseExplicitCliCommandAt(
  args: readonly string[],
  offset: number
): ExplicitCliCommand | undefined {
  const first = args[offset];
  const second = args[offset + 1];
  if (first === "init") {
    return { kind: "init" };
  }
  if (first === "setup") {
    return { kind: "setup" };
  }
  if (first === "config" && (second === "validate" || second === "show")) {
    return { kind: "config", action: second };
  }
  if (
    first === "runtime" &&
    (second === "status" ||
      second === "install" ||
      second === "path" ||
      second === "remove")
  ) {
    return { kind: "runtime", action: second };
  }
  if (first === "review" || first === "plan" || first === "apply") {
    return { kind: "workflow", action: first };
  }
  if (
    first === "providers" &&
    (second === "list" || second === "status" || second === "test")
  ) {
    return { kind: "provider", resource: "providers", action: second };
  }
  if (first === "models" && (second === "list" || second === "current")) {
    return { kind: "provider", resource: "models", action: second };
  }
  if (
    first === "mcp" &&
    (second === "list" ||
      second === "status" ||
      second === "validate" ||
      second === "test" ||
      second === "health" ||
      second === "add" ||
      second === "remove" ||
      second === "enable" ||
      second === "disable" ||
      second === "templates")
  ) {
    return { kind: "mcp", action: second };
  }
  if (
    first === "index" &&
    (second === "status" || second === "refresh" || second === "clear")
  ) {
    return { kind: "index", action: second };
  }
  return undefined;
}

export function parseExplicitCliCommand(args: readonly string[]): ExplicitCliCommand | undefined {
  return parseExplicitCliCommandAt(args, 0);
}

function findExplicitCommandStart(args: readonly string[]): number | undefined {
  for (let index = 0; index < args.length; index += 1) {
    if (parseExplicitCliCommandAt(args, index) !== undefined) {
      return index;
    }
    const arity = CLI_FLAGS[args[index] ?? ""];
    if (arity === "two") {
      index += 2;
    } else if (arity === "one") {
      index += 1;
    } else if (arity === "optional") {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        index += 1;
      }
    }
  }
  return undefined;
}

export function normalizeExplicitCommandArgs(args: readonly string[]): readonly string[] {
  const commandStart = findExplicitCommandStart(args);
  return commandStart === undefined || commandStart === 0
    ? args
    : [...args.slice(commandStart), ...args.slice(0, commandStart)];
}

function explicitCommandPrefixLength(args: readonly string[]): number {
  const command = parseExplicitCliCommand(args);
  if (command?.kind === "init") {
    return 1;
  }
  if (command?.kind === "setup") {
    return 1;
  }
  if (command?.kind === "config" || command?.kind === "runtime") {
    return 2;
  }
  if (command?.kind === "workflow") {
    return 1;
  }
  if (command?.kind === "provider" || command?.kind === "mcp" || command?.kind === "index") {
    return 2;
  }
  return 0;
}

export function validateCliArgs(args: readonly string[]): string | undefined {
  const commandPrefixLength = explicitCommandPrefixLength(args);
  for (let i = commandPrefixLength; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("-")) {
      return `Unexpected argument '${arg}'.`;
    }
    if ((arg === "--gitignore" || arg === "--dry-run") && commandPrefixLength === 0) {
      return `Unknown option '${arg}'.`;
    }

    const arity = CLI_FLAGS[arg];
    if (arity === undefined) {
      return `Unknown option '${arg}'.`;
    }
    if (arity === "none") {
      continue;
    }

    // A value may not start with `-`: that is how `--session --once` slipped
    // through before. Directory names that start with a dash still work as
    // `./-dir`.
    const wanted = arity === "two" ? 2 : 1;
    let found = 0;
    while (found < wanted) {
      const next = args[i + 1 + found];
      // MCP commands pass through arbitrary child-process arguments. A
      // repeated `--arg -y` or `--arg --root` is a value, not a CLI flag,
      // unless it is one of our own recognized flags (which still indicates a
      // missing value).
      if (
        found === 0 &&
        wanted === 1 &&
        arg === "--arg" &&
        next !== undefined &&
        next.startsWith("-") &&
        CLI_FLAGS[next] === undefined
      ) {
        found += 1;
        continue;
      }
      if (next === undefined || next.startsWith("-")) {
        break;
      }
      found += 1;
    }

    if (arity === "optional") {
      i += found;
      continue;
    }
    if (found < wanted) {
      return wanted === 2
        ? `${arg} requires two values.`
        : `${arg} requires a value.`;
    }
    i += wanted;
  }
  return undefined;
}

export function validatePreviewCliCombination(
  args: readonly string[],
  previewEvidence: boolean
): string | undefined {
  if (!previewEvidence) {
    return undefined;
  }
  const conflictingFlag = PREVIEW_EXCLUSIVE_FLAGS.find((flag) => args.includes(flag));
  return conflictingFlag === undefined
    ? undefined
    : `--preview-evidence cannot be combined with ${conflictingFlag}`;
}

export function validateA2aCliCombination(args: readonly string[]): string | undefined {
  const a2a = args.includes("--a2a");
  const hostOrPort = args.includes("--host") || args.includes("--port");
  if (hostOrPort && !a2a) {
    return "--host and --port require --a2a.";
  }
  if (!a2a) {
    return undefined;
  }
  const conflictingFlag = ["--acp", "--json", "--once", "--mcp-server", "--tools"].find(
    (flag) => args.includes(flag)
  );
  return conflictingFlag === undefined
    ? undefined
    : `--a2a cannot be combined with ${conflictingFlag}.`;
}

export function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

export function flagValues(args: readonly string[], flag: string): readonly string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

export function parseA2aPort(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(value)) {
    throw new Error("--port must be an integer between 1 and 65535.");
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("--port must be an integer between 1 and 65535.");
  }
  return port;
}

export function parseExecutorPreference(value: string | undefined): ExecutorPreference | undefined {
  if (value === undefined) return undefined;
  if (value === "local" || value === "rust-sandbox") return value;
  throw new Error("--executor must be one of: local, rust-sandbox.");
}

export function validateExplicitCommandFlags(
  command: ExplicitCliCommand,
  args: readonly string[]
): string | undefined {
  const allowed =
    command.kind === "init"
      ? new Set(["--cwd", "--project-state", "--gitignore", "--dry-run", "--json"])
      : command.kind === "setup"
        ? new Set(["--cwd", "--project-state", "--config", "--provider", "--model", "--json", "--non-interactive"])
      : command.kind === "config"
        ? new Set(["--cwd", "--project-state", "--config", "--json"])
        : command.kind === "runtime"
          ? new Set(["--runtime-version", "--runtime-release", "--runtime-dir", "--target", "--json"])
          : command.action === "review"
            ? new Set(["--cwd", "--base", "--head", "--json", "--non-interactive", "--event-stream"])
            : command.kind === "workflow"
              ? new Set(["--cwd", "--session", "--changes-file", "--plan-file", "--json", "--non-interactive", "--event-stream"])
              : command.kind === "provider"
                ? new Set(["--cwd", "--project-state", "--config", "--provider", "--model", "--profile", "--alias", "--json", "--non-interactive"])
                : command.kind === "mcp"
                  ? command.action === "add"
                    ? new Set([
                        "--cwd",
                        "--project-state",
                        "--config",
                        "--json",
                        "--name",
                        "--command",
                        "--arg",
                        "--env",
                        "--timeout-ms",
                        "--template",
                      ])
                    : command.action === "remove" ||
                        command.action === "enable" ||
                        command.action === "disable"
                      ? new Set(["--cwd", "--project-state", "--config", "--json", "--name"])
                      : command.action === "templates"
                        ? new Set(["--cwd", "--project-state", "--json"])
                        : new Set(["--cwd", "--project-state", "--config", "--json", "--non-interactive"])
                  : new Set(["--cwd", "--index-file", "--exclude", "--json", "--confirm", "--dry-run"]);
  const prefixLength = explicitCommandPrefixLength(args);
  for (let index = prefixLength; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg.startsWith("-") && !allowed.has(arg)) {
      const commandName =
        command.kind === "init"
          ? "init"
          : command.kind === "setup"
            ? "setup"
          : command.kind === "config"
            ? `config ${command.action}`
            : command.kind === "runtime"
              ? `runtime ${command.action}`
              : command.kind === "provider"
                ? `${command.resource} ${command.action}`
                : command.kind === "mcp"
                  ? `mcp ${command.action}`
                  : command.kind === "index"
                    ? `index ${command.action}`
                    : command.action;
      return `${arg} is not supported by ${commandName}.`;
    }
    const arity = CLI_FLAGS[arg];
    if (arity === "one") {
      index += 1;
    } else if (arity === "two") {
      index += 2;
    } else if (arity === "optional") {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        index += 1;
      }
    }
  }
  return undefined;
}
