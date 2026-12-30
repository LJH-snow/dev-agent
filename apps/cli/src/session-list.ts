import { opendir, stat } from "node:fs/promises";
import { join } from "node:path";
import { FileMemory, type EvidenceSummary } from "@dev-agent/agent-core";
import type { ChatUsage } from "@dev-agent/model";
import { sessionDir } from "./session-paths.js";
import { safeTerminalText } from "./tui-renderer.js";

export const MAX_SESSION_LIST_ENTRIES = 256;

export interface SessionListRow {
  file: string;
  size: number;
  modified: Date;
  usage?: ChatUsage;
  evidenceSummary?: EvidenceSummary;
}

export interface SessionListCandidate extends SessionListRow {
  metadataReadable: boolean;
}

export function compareSessionListRows(left: SessionListRow, right: SessionListRow): number {
  const modified = right.modified.getTime() - left.modified.getTime();
  if (modified !== 0) {
    return modified;
  }
  if (left.file < right.file) {
    return -1;
  }
  if (left.file > right.file) {
    return 1;
  }
  return 0;
}

export function insertNewestSessionCandidate(
  candidates: SessionListCandidate[],
  candidate: SessionListCandidate
): void {
  const insertionIndex = candidates.findIndex(
    (existing) => compareSessionListRows(candidate, existing) < 0
  );
  if (insertionIndex < 0) {
    if (candidates.length < MAX_SESSION_LIST_ENTRIES) {
      candidates.push(candidate);
    }
    return;
  }
  candidates.splice(insertionIndex, 0, candidate);
  if (candidates.length > MAX_SESSION_LIST_ENTRIES) {
    candidates.pop();
  }
}

export async function collectSessionList(
  directory: string
): Promise<{ readonly rows: SessionListRow[]; readonly total: number }> {
  const candidates: SessionListCandidate[] = [];
  let total = 0;
  try {
    const handle = await opendir(directory);
    for await (const entry of handle) {
      if (!entry.name.endsWith(".json")) {
        continue;
      }
      total += 1;
      let candidate: SessionListCandidate;
      try {
        const info = await stat(join(directory, entry.name));
        candidate = {
          file: entry.name,
          size: info.size,
          modified: info.mtime,
          metadataReadable: true,
        };
      } catch {
        candidate = {
          file: entry.name,
          size: 0,
          modified: new Date(0),
          metadataReadable: false,
        };
      }
      insertNewestSessionCandidate(candidates, candidate);
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { rows: [], total: 0 };
    }
    throw error;
  }

  if (candidates.length === 0) {
    return { rows: [], total };
  }

  const rows: SessionListRow[] = [];
  for (const candidate of candidates) {
    if (!candidate.metadataReadable) {
      rows.push(candidate);
      continue;
    }
    try {
      const filePath = join(directory, candidate.file);
      const memory = new FileMemory({ filePath });
      const metadata = await memory.getMetadata();
      const evidenceSummary = await memory.evidenceSummary();
      rows.push({
        file: candidate.file,
        size: candidate.size,
        modified: candidate.modified,
        usage: metadata?.usage,
        evidenceSummary,
      });
    } catch {
      rows.push(candidate);
    }
  }

  rows.sort(compareSessionListRows);
  return { rows, total };
}

export async function listSessions(
  jsonOutput = false,
  baseDirectory = process.cwd(),
  projectState = false
): Promise<void> {
  const directory = sessionDir(baseDirectory, projectState);
  const printEmpty = (): void => {
    console.log(
      jsonOutput
        ? JSON.stringify({ sessions: [], truncated: false, total: 0 })
        : "No sessions found."
    );
  };
  const { rows, total } = await collectSessionList(directory);
  if (rows.length === 0) {
    printEmpty();
    return;
  }

  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          sessions: rows.map((row) => ({
            file: row.file,
            size: row.size,
            modifiedAt: row.modified.toISOString(),
            usage: row.usage ?? null,
            evidenceSummary: row.evidenceSummary ?? null,
          })),
          truncated: total > rows.length,
          total,
        },
        null,
        2
      )
    );
    return;
  }
  console.log(`Sessions (${rows.length}) in ${safeTerminalText(directory)}:`);
  for (const row of rows) {
    const file = safeTerminalText(row.file);
    const tokens = row.usage ? `  ${row.usage.totalTokens} tokens` : "";
    const evidence = row.evidenceSummary
      ? `  evidence=${row.evidenceSummary.validations}/${row.evidenceSummary.changeSets} protected=${row.evidenceSummary.protectedChangeSets}`
      : "";
    console.log(
      `  ${file.padEnd(32)} ${String(row.size).padStart(10)} bytes${tokens}${evidence}  ${row.modified.toISOString()}`
    );
  }
}
