import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveRuntimePath(value: string | undefined, baseDirectory: string): string | undefined {
  if (value === undefined || value.trim() === "") {
    return undefined;
  }
  return resolve(baseDirectory, value);
}

export function sessionDir(baseDirectory = process.cwd(), projectState = false): string {
  return (
    resolveRuntimePath(process.env.DEV_AGENT_SESSION_DIR, baseDirectory) ??
    (projectState
      ? join(baseDirectory, ".dev-agent", "sessions")
      : join(homedir(), ".dev-agent", "sessions"))
  );
}

export function memoryFilePath(
  sessionId = "default",
  baseDirectory = process.cwd(),
  projectState = false
): string {
  return (
    resolveRuntimePath(process.env.DEV_AGENT_MEMORY_FILE, baseDirectory) ??
    join(sessionDir(baseDirectory, projectState), `${sessionId}.json`)
  );
}
