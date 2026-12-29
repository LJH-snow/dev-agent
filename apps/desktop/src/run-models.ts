import { createHash } from "node:crypto";
import {
  parseModelProfiles, resolveModelRoutingConfig, resolveModelSelection, SessionModelBudget,
  type ModelProvider, type PriceTable,
} from "@dev-agent/model";
import { createDesktopProvider, loadDesktopConfig } from "./chat-session.js";
import { validEvalModelLabel } from "@dev-agent/agent-core";

export interface RunModel {
  readonly id: string;
  readonly label: string;
  readonly provider: ModelProvider;
}

export interface RunSelection {
  readonly models: readonly RunModel[];
  readonly pricing?: PriceTable;
  readonly serial: boolean;
}

/** Resolve the selected profile once. Benchmarks must not silently switch models on failure. */
export class RunModels {
  private readonly choices: RunModel[] = [];
  private readonly prices?: PriceTable;
  private readonly limits;
  readonly #settingsAtLoad: string;

  constructor(private readonly configPath?: string) {
    const config = loadDesktopConfig(configPath);
    this.#settingsAtLoad = this.settingsId(config);
    this.prices = config.pricing;
    this.limits = resolveModelRoutingConfig(config.routing).budget;
    const pinned = ["DEV_AGENT_MODEL_PROVIDER", "DEV_AGENT_MODEL", "DEV_AGENT_MODEL_PROFILE", "DEV_AGENT_MODEL_ALIAS"]
      .some(key => !!process.env[key]?.trim());
    const names = pinned ? [] : Object.keys(parseModelProfiles(config).profiles)
      .filter(name => name !== "default" && /^[a-z0-9][a-z0-9._-]{0,47}$/iu.test(name) && validEvalModelLabel(name))
      .slice(0, 15);
    const seen = new Set<string>();
    for (const id of ["default", ...names]) {
      try {
        const { selection } = resolveModelSelection({ config, env: process.env, ...(id === "default" ? {} : { profile: id }) });
        const provider = createDesktopProvider(selection, config);
        const label = provider.id + "/" + provider.model;
        if (seen.has(label) || !validEvalModelLabel(label)) continue;
        seen.add(label);
        this.choices.push({ id, label, provider });
      } catch {
        // Disabled or unconfigured providers aren't selectable. Never forward credentials or errors.
      }
    }
  }

  // Keep the identity private. A report must never reveal even a digest of the user's connection settings.
  private settingsId(config: ReturnType<typeof loadDesktopConfig>) {
    const { defaultProvider, defaultModel, defaultProfile, defaultAlias, profile, alias, profiles, aliases,
      providers, apiKeys, baseUrls, routing, pricing } = config;
    return createHash("sha256").update(JSON.stringify([defaultProvider, defaultModel, defaultProfile, defaultAlias,
      profile, alias, profiles, aliases, providers, apiKeys, baseUrls, routing, pricing])).digest("hex");
  }

  settingsUnchanged(): boolean {
    try { return this.#settingsAtLoad === this.settingsId(loadDesktopConfig(this.configPath)); }
    catch { return false; }
  }

  list() {
    return this.choices.map(({ id, label }) => ({ id, label }));
  }

  select(ids: unknown, limit: number): RunSelection | undefined {
    if (!Array.isArray(ids) || !ids.length || ids.length > limit || new Set(ids).size !== ids.length) return;
    const models: RunModel[] = [];
    const budget = new SessionModelBudget(this.limits, this.prices);
    for (const id of ids) {
      const choice = this.choices.find(item => item.id === id);
      if (!choice) return;
      budget.canStart(choice.provider.model);
      models.push({ ...choice, provider: budget.wrap(choice.provider) });
    }
    return {
      models, pricing: this.prices,
      serial: this.limits.maxTokens !== undefined || this.limits.maxCostUsd !== undefined,
    };
  }
}
