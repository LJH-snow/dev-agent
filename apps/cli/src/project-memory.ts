import {
  ProjectMemoryStore,
  ProjectMemorySuggestionError,
  type ProjectMemoryCategory,
  type ProjectMemoryConfidence,
  type ProjectMemoryRecord,
} from "@dev-agent/agent-core";
import { redactSensitiveText, sanitizeTerminalText } from "./tui-renderer.js";

export {
  ProjectMemoryStore, ProjectMemorySuggestionError, projectMemoryFilePath,
  type ProjectMemoryAddInput, type ProjectMemoryCategory, type ProjectMemoryConfidence,
  type ProjectMemoryOptions, type ProjectMemoryRecord, type ProjectMemorySuggestion,
} from "@dev-agent/agent-core";

const MEMORY_ID = /^memory-[a-z0-9]{4,64}$/iu;
const CANDIDATE_ID = /^suggestion-[a-f0-9]{12}$/u;

export type ProjectMemoryCommand =
  | { readonly kind: "list" }
  | { readonly kind: "add"; readonly content: string; readonly source: string;
      readonly confidence: ProjectMemoryConfidence; readonly contextEnabled?: boolean }
  | { readonly kind: "search" | "recall"; readonly query: string }
  | { readonly kind: "suggest"; readonly text?: string }
  | { readonly kind: "accept"; readonly id: string; readonly contextEnabled: boolean }
  | { readonly kind: "edit"; readonly id: string; readonly content: string;
      readonly source?: string; readonly confidence?: ProjectMemoryConfidence;
      readonly category?: ProjectMemoryCategory; readonly contextEnabled: boolean }
  | { readonly kind: "context"; readonly id: string; readonly enabled: boolean }
  | { readonly kind: "forget"; readonly id: string };

export interface ProjectMemoryCommandOptions {
  readonly store: ProjectMemoryStore;
  readonly confirm: (prompt: string) => Promise<boolean>;
}

export interface ProjectMemoryCommandResult {
  readonly ok: boolean;
  readonly message: string;
  readonly command?: ProjectMemoryCommand["kind"];
}

function tokenize(value: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (const character of value) {
    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else current += character;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (/\s/u.test(character)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else current += character;
  }
  if (quote !== undefined || escaped) return undefined;
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export function parseProjectMemoryCommand(value: string): ProjectMemoryCommand | undefined {
  if (value.length > 65_536) return undefined;
  const tokens = tokenize(value.trim().replace(/^\//u, ":"));
  if (tokens?.[0]?.toLowerCase() !== ":memory") return undefined;
  if (tokens.length === 1) return { kind: "list" };
  const action = tokens[1]?.toLowerCase();
  const id = tokens[2] ?? "";
  if (action === "search" || action === "recall") {
    const query = oneLine(tokens.slice(2).join(" "), action === "search" ? 120 : 1024).trim();
    return query ? { kind: action, query } : undefined;
  }
  if (action === "suggest") {
    const text = tokens.slice(2).join(" ").trim();
    return text ? { kind: "suggest", text } : { kind: "suggest" };
  }
  if (action === "accept") {
    if (!CANDIDATE_ID.test(id) || !(tokens.length === 3 || (tokens.length === 4 && tokens[3] === "--context"))) return undefined;
    return { kind: "accept", id, contextEnabled: tokens[3] === "--context" };
  }
  if (action === "edit") {
    if (!MEMORY_ID.test(id)) return undefined;
    let source: string | undefined;
    let confidence: ProjectMemoryConfidence | undefined;
    let category: ProjectMemoryCategory | undefined;
    let contextEnabled = false;
    const content: string[] = [];
    for (let index = 3; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (token === "--context") {
        contextEnabled = true;
      } else if (token === "--source" || token === "--confidence" || token === "--category") {
        const next = tokens[++index];
        if (!next || next.startsWith("--")) return undefined;
        if (token === "--source") source = next;
        else if (token === "--confidence") {
          if (next !== "low" && next !== "medium" && next !== "high") return undefined;
          confidence = next;
        } else {
          if (next !== "architecture" && next !== "convention" && next !== "decision") return undefined;
          category = next;
        }
      } else if (token.startsWith("--")) return undefined;
      else content.push(token);
    }
    const note = content.join(" ").trim();
    if (!note || note.length > 2000 || oneLine(note, 2000) !== note) return undefined;
    if (source !== undefined && (!source.trim() || source.length > 120 || oneLine(source) !== source)) return undefined;
    return {
      kind: "edit", id, content: note,
      ...(source === undefined ? {} : { source }),
      ...(confidence === undefined ? {} : { confidence }),
      ...(category === undefined ? {} : { category }),
      contextEnabled,
    };
  }
  if (action === "context") {
    if (!MEMORY_ID.test(id) || tokens.length !== 4 || (tokens[3] !== "on" && tokens[3] !== "off")) return undefined;
    return { kind: "context", id, enabled: tokens[3] === "on" };
  }
  if (action === "forget") return tokens.length === 3 && MEMORY_ID.test(id) ? { kind: "forget", id } : undefined;
  if (action !== "add") return undefined;

  let source = "user";
  let confidence: ProjectMemoryConfidence = "medium";
  let contextEnabled = false;
  const content: string[] = [];
  for (let index = 2; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === "--context") {
      contextEnabled = true;
    } else if (token === "--source" || token === "--confidence") {
      const next = tokens[++index];
      if (!next || next.startsWith("--")) return undefined;
      if (token === "--source") source = next;
      else if (next === "low" || next === "medium" || next === "high") confidence = next;
      else return undefined;
    } else if (token.startsWith("--")) return undefined;
    else content.push(token);
  }
  const note = content.join(" ").trim();
  if (!note || note.length > 2000 || !source.trim() || source.length > 120
    || oneLine(note, 2000) !== note || oneLine(source) !== source) return undefined;
  return { kind: "add", content: note, source, confidence, ...(contextEnabled ? { contextEnabled } : {}) };
}

export function isProjectMemoryCommand(value: string): boolean {
  return /^\s*[:/]memory(?:\s|$)/iu.test(value);
}

export async function executeProjectMemoryCommand(
  value: string | ProjectMemoryCommand,
  options: ProjectMemoryCommandOptions,
): Promise<ProjectMemoryCommandResult> {
  const command = typeof value === "string" ? parseProjectMemoryCommand(value) : value;
  if (!command) {
    return {
      ok: false,
      message: "Usage: :memory · :memory suggest [text] · :memory accept <suggestion-id> [--context] · "
        + ":memory add [--context] [--source <source>] [--confidence low|medium|high] <note> · "
        + ":memory edit <id> [--context] [--source <source>] [--confidence low|medium|high] [--category architecture|convention|decision] <note> · "
        + ":memory search <query> · :memory recall <query> · :memory context <id> on|off · :memory forget <id>",
    };
  }
  const { store, confirm } = options;
  const result = (ok: boolean, message: string) => ({ ok, message, command: command.kind });
  try {
    switch (command.kind) {
      case "list":
        return result(true, formatProjectMemory(await store.list()));
      case "search":
        return result(true, formatProjectMemory(await store.search(command.query), "Project memory search · " + oneLine(command.query)));
      case "recall":
        return result(true, formatProjectMemory(await store.recall(command.query), "Project memory · eligible model context", 2000));
      case "suggest": {
        const suggestions = await store.suggest(command.text);
        if (!suggestions.length) return result(true, "No new project memory suggestions.");
        return result(true, [
          "Project memory suggestions · review before saving",
          ...suggestions.map(s => "- " + s.id + " [" + s.category + ", " + s.confidence + "] " + oneLine(s.content, 320) + " · " + oneLine(s.source)),
          "Use :memory accept <suggestion-id> [--context] within 10 minutes. Notes stay local by default.",
        ].join("\n"));
      }
      case "add":
      case "accept": {
        const note = command.kind === "add" ? command : store.getSuggestion(command.id);
        const scope = command.contextEnabled ? " and allow relevant notes in model context" : " locally only";
        const yes = await confirm("Save project memory" + scope + " [" + note.confidence + "] from "
          + oneLine(note.source) + ': "' + oneLine(note.content, 2000) + '"?');
        if (!yes) return result(false, "Project memory not saved.");
        const saved = command.kind === "add" ? await store.add(command) : await store.accept(command.id, command.contextEnabled);
        return result(true, "Saved project memory " + saved.id + ".");
      }
      case "edit": {
        const record = (await store.list()).find(r => r.id === command.id);
        if (!record) return result(false, "Project memory was not found.");
        const scope = command.contextEnabled ? " and allow it in model context" : " locally only";
        const yes = await confirm("Update project memory " + record.id + scope + ': "' + oneLine(command.content, 2000) + '"?');
        if (!yes) return result(false, "Project memory not updated.");
        const saved = await store.update(command.id, {
          content: command.content,
          ...(command.source === undefined ? {} : { source: command.source }),
          ...(command.confidence === undefined ? {} : { confidence: command.confidence }),
          ...(command.category === undefined ? {} : { category: command.category }),
          contextEnabled: command.contextEnabled,
        }, record);
        return result(true, "Updated project memory " + saved.id
          + (record.contextEnabled && !command.contextEnabled ? ". Recall permission was cleared; enable it again if needed." : "."));
      }
      case "context":
      case "forget": {
        const record = (await store.list()).find(r => r.id === command.id);
        if (!record) return result(false, "Project memory was not found.");
        const action = command.kind === "forget" ? "Forget project memory"
          : command.enabled ? "Allow this note in relevant model context" : "Remove this note from model context";
        if (!await confirm(action + " " + record.id + ': "' + oneLine(record.content, 2000) + '"?')) {
          return result(false, "Project memory kept.");
        }
        if (command.kind === "forget") {
          const removed = await store.forget(record.id, record);
          return result(removed, removed ? "Forgot project memory " + record.id + "." : "Project memory was not found.");
        }
        await store.setContext(record.id, command.enabled, record);
        return result(true, "Model context " + (command.enabled ? "enabled" : "disabled") + " for " + record.id + ".");
      }
    }
  } catch (error) {
    return result(false, error instanceof ProjectMemorySuggestionError ? error.message
      : "Project memory operation failed. Check the note, permissions and project state.");
  }
}

function formatProjectMemory(records: readonly ProjectMemoryRecord[], heading = "Project memory", size = 240): string {
  if (!records.length) return heading + "\nNo project memory found.";
  return [
    heading + " · " + records.length,
    ...records.map(record => "- " + record.id + " [" + record.confidence + (record.contextEnabled ? ", context" : ", local")
      + "] " + oneLine(record.content, size) + " · source=" + oneLine(record.source) + " · " + oneLine(record.updatedAt, 10)),
  ].join("\n");
}

function oneLine(value: string, limit = 240): string {
  return sanitizeTerminalText(redactSensitiveText(value)).replace(/[\r\n]+/gu, " ").slice(0, limit);
}
