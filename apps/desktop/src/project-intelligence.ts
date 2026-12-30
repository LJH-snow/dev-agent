import { createHash } from "node:crypto";
import { ProjectMemoryStore, ProjectMemorySuggestionError, type ProjectMemoryRecord } from "@dev-agent/agent-core";
import type { ChatSession } from "./chat-session.js";

export type RoutingSession = Pick<ChatSession, "routingSnapshot" | "setRoutingMode" | "setUseEvaluations" | "previewRouting">;

type RequestBody = Record<string, unknown>;
const error = (status: number, code: string) => ({ status, body: { code } });

function revision(record: ProjectMemoryRecord): string {
  return createHash("sha256").update(JSON.stringify(record)).digest("hex");
}

function only(body: RequestBody, fields: readonly string[]) {
  return Object.keys(body).every(key => fields.includes(key));
}

export async function projectMemoryRequest(store: ProjectMemoryStore, url: URL, body?: RequestBody) {
  if ([...url.searchParams.keys()].length && (body || url.search !== "?suggest=1")) return error(400, "invalid-request");
  try {
    const suggestions = url.search ? await store.suggest() : undefined;
    if (body) {
      if (body.confirm !== true) return error(400, "confirmation-required");
      const { action, id, recall } = body;
      if (action !== "forget" && typeof recall !== "boolean") return error(400, "invalid-request");
      switch (action) {
        case "add":
          if (!only(body, ["action", "confirm", "content", "recall"]) || typeof body.content !== "string"
            || !body.content.trim() || body.content.length > 2000) return error(400, "invalid-note");
          await store.add({ content: body.content, contextEnabled: recall === true });
          break;
        case "accept":
          if (!only(body, ["action", "confirm", "id", "recall"]) || typeof id !== "string" || id.length > 96) {
            return error(400, "invalid-request");
          }
          await store.accept(id, recall === true);
          break;
        case "edit": {
          if (!only(body, ["action", "confirm", "id", "revision", "content", "recall"])
            || typeof id !== "string" || id.length > 96 || typeof body.revision !== "string"
            || typeof body.content !== "string" || !body.content.trim() || body.content.length > 2000) {
            return error(400, "invalid-note");
          }
          const current = (await store.list()).find(item => item.id === id);
          if (!current || revision(current) !== body.revision) return error(409, "stale-memory");
          await store.update(id, { content: body.content, contextEnabled: recall === true }, current);
          break;
        }
        case "recall":
        case "forget": {
          const fields = ["action", "confirm", "id", "revision"];
          if (action === "recall") fields.push("recall");
          if (!only(body, fields) || typeof id !== "string" || typeof body.revision !== "string") return error(400, "invalid-request");
          const current = (await store.list()).find(item => item.id === id);
          if (!current || revision(current) !== body.revision) return error(409, "stale-memory");
          if (action === "recall") await store.setContext(id, recall === true, current);
          else if (!await store.forget(id, current)) return error(409, "stale-memory");
          break;
        }
        default: return error(400, "invalid-request");
      }
    }
    const records = (await store.list()).map(record => ({
      id: record.id, content: record.content, source: record.source, category: record.category,
      confidence: record.confidence, recall: record.contextEnabled === true, revision: revision(record),
    }));
    return { status: 200, body: { records, ...(suggestions ? { suggestions } : {}) } };
  } catch (cause) {
    if (cause instanceof ProjectMemorySuggestionError) return error(409, "stale-suggestion");
    return body ? error(409, "memory-update-rejected") : error(500, "memory-unavailable");
  }
}

export async function modelRoutingRequest(
  url: URL, body: RequestBody | undefined, lookup: (id: string) => Partial<RoutingSession> | undefined,
  busy: (id: string) => boolean,
) {
  const id = body ? body.sessionId : url.searchParams.get("sessionId");
  const action = body && Object.keys(body).find(key => key !== "sessionId");
  if (typeof id !== "string" || !/^[a-z0-9_-]{1,96}$/u.test(id)
    || (body ? !!url.search || !action || !only(body, ["sessionId", action])
      || !["useEvaluations", "preview", "mode"].includes(action) : [...url.searchParams].length !== 1)) {
    return error(400, "invalid-request");
  }
  const mode = body?.mode;
  const draft = body?.preview;
  if (action === "preview" && (typeof draft !== "string" || !draft.trim() || draft.length > 65_536)) return error(400, "invalid-request");
  if (action === "useEvaluations" && typeof body?.useEvaluations !== "boolean") return error(400, "invalid-request");
  if (action === "mode" && mode !== "auto" && mode !== "fast" && mode !== "balanced" && mode !== "deep") {
    return error(400, "invalid-mode");
  }
  if (body && busy(id)) return error(409, "session-busy");
  const session = lookup(id);
  if (!session?.routingSnapshot) return error(404, "routing-unavailable");
  if (action === "preview" && typeof draft === "string") {
    if (!session.previewRouting) return error(404, "routing-unavailable");
    try { return { status: 200, body: { preview: true, routing: await session.previewRouting(draft) } }; }
    catch { return error(409, "preview-unavailable"); }
  }
  if (action === "useEvaluations") {
    if (!session.setUseEvaluations?.(body?.useEvaluations === true)) return error(409, "evaluations-unavailable");
  } else if (body && !session.setRoutingMode?.(mode as Parameters<RoutingSession["setRoutingMode"]>[0])) {
    return error(409, "mode-unavailable");
  }
  return { status: 200, body: session.routingSnapshot() };
}
