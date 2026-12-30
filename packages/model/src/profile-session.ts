import { AdaptiveModelProvider, ModelRoutingController, resolveModelRoutingConfig, type AdaptiveRouteDecision, type ModelRoutingConfig } from "./adaptive-routing.js";
import { FallbackModelProvider } from "./fallback-provider.js";
import type { EvaluationReader, RouteEvaluation } from "./evaluation-routing.js";
import { SessionModelBudget } from "./model-budget.js";
import { resolveModelSelection, type CliConfigLike, type ModelSelection, type ModelSelectionResult } from "./model-profiles.js";
import type { PriceTable } from "./pricing.js";
import { ModelSpeedModeController, SpeedModeModelProvider, type ModelSpeedMode } from "./speed-mode.js";
import type { ModelProvider } from "./types.js";

const tiers = ["fast", "balanced", "deep"] as const;

interface SessionOptions {
  readonly config: CliConfigLike & { readonly routing?: unknown; readonly pricing?: PriceTable };
  readonly initial: ModelSelectionResult;
  readonly pinned: boolean;
  readonly create: (selection: ModelSelection) => ModelProvider;
  readonly speed?: ModelSpeedModeController;
  readonly readEvaluations?: EvaluationReader;
  readonly onSelection?: (result: ModelSelectionResult) => void;
}

function publicLabel(value: string): string {
  if (
    /(?:^|[/\\])(?:Users|home|root|private|tmp|etc|var|opt|usr|workspace)(?:[/\\]|$)|[a-z]:[/\\]|\\\\|(?:^|[^a-z0-9])~\/|(?:^|[^a-z0-9])file:\/\/|[a-z][a-z0-9+.-]*:\/\/|[\x00-\x1f\x7f-\x9f]|(?:sk-|pk-|gh[pousr]_|github_pat_|xox[baprs]-|bearer\s|(?:token|secret|key|password|passphrase|authorization)\s*[:=]|api[_-]?key)|[a-z0-9._%+-]+:[^\s@]+@/iu.test(value)
  ) return "[redacted]";
  return value.slice(0, 128);
}

function publicEvaluation(value: RouteEvaluation) {
  return {
    category: value.category, status: value.status,
    ...(value.winner ? { winner: publicLabel(value.winner) } : {}),
    ...(value.reference ? { reference: { ...value.reference } } : {}),
    comparisons: value.comparisons.map(row => ({ ...row, opponent: publicLabel(row.opponent) })),
  };
}

function publicRoute(decision: AdaptiveRouteDecision, provider: ModelProvider["id"], model: string) {
  return {
    tier: decision.mode, reason: decision.selection, complexity: decision.reason,
    ...(decision.task ? { task: decision.task } : {}),
    ...(decision.profile ? { profile: publicLabel(decision.profile) } : {}),
    ...(decision.evaluation ? { evaluation: publicEvaluation(decision.evaluation) } : {}),
    provider, model: publicLabel(model),
  };
}

/** Owns a single conversation's explicitly configured choices, usage and performance samples. */
export class ProfileSession {
  readonly controller: ModelRoutingController;
  readonly budget: SessionModelBudget;
  readonly provider: AdaptiveModelProvider;
  private readonly candidates: { tier: ModelSpeedMode; profile: string; provider: string; model: string }[] = [];
  private last?: { decision: AdaptiveRouteDecision; primary: string };
  private readonly pinned: boolean;
  private readonly taskTiers?: ModelRoutingConfig["taskTiers"];
  private readonly readEvaluations?: EvaluationReader;

  constructor(options: SessionOptions) {
    const routing = resolveModelRoutingConfig(options.config.routing);
    const speed = options.speed ?? new ModelSpeedModeController();
    this.taskTiers = options.pinned ? undefined : routing.taskTiers;
    this.controller = new ModelRoutingController(speed, this.taskTiers);
    if (routing.mode === "manual") {
      const initialTier = routing.profiles[speed.mode] ? speed.mode : tiers.find(tier => routing.profiles[tier]);
      this.controller.setManualMode(initialTier ?? speed.mode);
    }
    this.budget = new SessionModelBudget(routing.budget, options.config.pricing);
    this.pinned = options.pinned;

    const create = (selection: ModelSelection) => {
      const concrete = options.create(selection);
      return options.speed || Object.keys(routing.profiles).length > 0
        ? new SpeedModeModelProvider(concrete, speed) : concrete;
    };
    const build = (choice: ModelSelectionResult) => {
      if (!choice.metadata.fallback.enabled) return create(choice.selection);
      return new FallbackModelProvider({
        config: options.config, initial: choice, createProvider: create,
        onSelectionChange: options.onSelection,
      });
    };
    const choices = new Map<string, ModelSelectionResult>();
    for (const tier of tiers) {
      const values = routing.profiles[tier];
      for (const profile of typeof values === "string" ? [values] : values ?? []) {
        const choice = resolveModelSelection({ config: options.config, profile });
        choices.set(profile, choice);
        this.candidates.push({ tier, profile: publicLabel(profile), provider: choice.selection.provider,
          model: publicLabel(choice.selection.model ?? "(default)") });
      }
    }
    const codingTiers = new Set(Object.values(this.taskTiers ?? {}));
    if (Object.keys(this.taskTiers ?? {}).length < 3) {
      codingTiers.add("balanced");
      codingTiers.add("deep");
    }
    const canCompare = tiers.some(tier => {
      const models = this.candidates.filter(c => c.tier === tier).map(c => c.provider + "/" + c.model);
      return codingTiers.has(tier) && new Set(models).size > 1;
    });
    if (!options.pinned && canCompare) {
      this.readEvaluations = options.readEvaluations;
    }
    this.provider = new AdaptiveModelProvider({
      initial: build(options.initial),
      controller: this.controller,
      profiles: routing.profiles,
      explicit: options.pinned,
      budget: this.budget,
      readEvaluations: routing.useEvaluations ? this.readEvaluations : undefined,
      resolveProfile: name => {
        const selection = choices.get(name);
        // Building a client is local. Missing credentials exclude this candidate before scoring.
        if (selection) return build(selection);
        return undefined;
      },
      onRoute: decision => {
        this.last = { decision, primary: this.provider.id + "/" + this.provider.model };
        const selection = decision.profile ? choices.get(decision.profile) : options.initial;
        if (selection) options.onSelection?.(selection);
      },
    });
  }

  setUseEvaluations(enabled: boolean): boolean {
    if (!this.readEvaluations) return false;
    this.provider.setEvaluationReader(enabled ? this.readEvaluations : undefined);
    return true;
  }

  async preview(prompt: string) {
    const { decision, provider, model, estimatedRequestCostUsd } = await this.provider.preview(prompt);
    return { ...publicRoute(decision, provider, model), estimatedRequestCostUsd };
  }

  setMode(mode: "auto" | ModelSpeedMode): boolean {
    if (this.pinned || !this.candidates.length) return false;
    if (mode === "auto") this.controller.setAutoMode();
    else {
      if (!this.candidates.some(candidate => candidate.tier === mode)) return false;
      this.controller.setManualMode(mode);
    }
    return true;
  }

  snapshot() {
    const { controller, provider, last } = this;
    return {
      configured: this.candidates.length > 0, pinned: this.pinned,
      ...(this.taskTiers ? { taskTiers: { ...this.taskTiers } } : {}),
      evaluationsAvailable: !!this.readEvaluations, useEvaluations: provider.useEvaluations,
      mode: controller.mode === "auto" ? "auto" : controller.currentMode,
      candidates: this.candidates.map(item => ({ ...item })),
      ...(last ? { last: {
        ...publicRoute(last.decision, provider.id, provider.model),
        ...(last.primary !== provider.id + "/" + provider.model
          ? { usedFallback: true, primary: publicLabel(last.primary) } : {}),
      } } : {}),
      budget: this.budget.snapshot(),
      history: provider.history().map(({ mode, profile, ...stats }) => ({ ...stats, profile: publicLabel(profile), tier: mode })),
    };
  }
}
