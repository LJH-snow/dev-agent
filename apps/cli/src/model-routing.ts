import type { ModelRoutingController, ProfileSession, SessionModelBudget } from "@dev-agent/model";

export {
  AdaptiveModelProvider, ModelRoutingController, classifyPromptRoute, resolveModelRoutingConfig,
  type AdaptiveModelProviderOptions, type ModelRouteDecision, type ModelRouteReason,
  type ModelRoutingConfig, type ModelRoutingPolicy,
} from "@dev-agent/model";

export function executeModelRoutingCommand(
  command: string, routing: ModelRoutingController, budget: SessionModelBudget, session?: Pick<ProfileSession, "setUseEvaluations">,
): string | undefined {
  command = command.trim().replace(/^\//u, ":");
  if (command === ":route") return `${routing.describe()} · auto selects fast for greetings and short text tasks, balanced for normal work, deep for complex work.`;
  if (command === ":route auto") { routing.setAutoMode(); return "Routing: auto enabled."; }
  if (command === ":route manual") { routing.setManualMode(routing.currentMode); return `Routing: manual · mode=${routing.currentMode}.`; }
  if (command === ":route eval on" || command === ":route eval off") {
    const enabled = command.endsWith(" on");
    if (!session?.setUseEvaluations(enabled)) return "Evaluation routing unavailable. Map two distinct models to a coding tier and remove fixed model overrides.";
    return enabled ? "Evaluation routing enabled for this session in auto mode. A higher-scoring model can cost more."
      : "Evaluation routing disabled for this session.";
  }
  if (command.startsWith(":route ")) return "Usage: :route [auto|manual|eval on|eval off|preview <prompt>]";
  if (command === ":budget") { const snapshot = budget.snapshot(); return `Budget: tokens=${snapshot.tokens}${snapshot.limits.maxTokens === undefined ? "" : `/${snapshot.limits.maxTokens}`} cost=$${snapshot.estimatedCostUsd.toFixed(6)}${snapshot.limits.maxCostUsd === undefined ? "" : `/$${snapshot.limits.maxCostUsd}`} duration=${snapshot.durationMs}ms${snapshot.limits.maxDurationMs === undefined ? "" : `/${snapshot.limits.maxDurationMs}`} requests=${snapshot.requests}`; }
  if (!command.startsWith(":budget ")) return undefined;
  const parts = command.slice(":budget ".length).trim().split(/\s+/u);
  if (parts.length !== 2 || !["tokens", "cost", "duration"].includes(parts[0]!)) return "Usage: :budget <tokens|cost|duration> <value|off>";
  const key = parts[0] === "tokens" ? "maxTokens" : parts[0] === "cost" ? "maxCostUsd" : "maxDurationMs";
  if (parts[1] === "off") { budget.setLimit(key, undefined); return `Budget ${parts[0]}: unlimited.`; }
  const value = Number(parts[1]);
  if (!Number.isFinite(value) || value < 0 || ((key !== "maxCostUsd") && !Number.isSafeInteger(value))) return "Usage: :budget <tokens|cost|duration> <value|off>";
  budget.setLimit(key, value);
  return `Budget ${parts[0]}: ${value}.`;
}
