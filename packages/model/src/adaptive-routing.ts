import { AsyncLocalStorage } from "node:async_hooks";
import type { ChatCompletion, ChatMessage, ChatOptions, ChatStreamOptions, ModelProvider } from "./types.js";
import { ModelSpeedModeController, type ModelSpeedMode } from "./speed-mode.js";
import { BudgetRefusal, type SessionModelBudget } from "./model-budget.js";
import {
  codingTaskCategory, compareEvaluations, type CodingTaskCategory, type EvaluationMatch, type EvaluationReader, type RouteEvaluation,
} from "./evaluation-routing.js";

export type ModelRouteReason = "greeting" | "short-text" | "standard" | "complex" | "large-request" | "task-tier" | "manual";
export interface ModelRouteDecision {
  readonly mode: ModelSpeedMode;
  readonly reason: ModelRouteReason;
  readonly task?: CodingTaskCategory;
}
export interface AdaptiveRouteDecision extends ModelRouteDecision {
  readonly profile?: string;
  readonly selection: "manual" | "explicit" | "default" | "configured" | "price" | "history" | "latency" | "budget" | "evaluation";
  readonly evaluation?: RouteEvaluation;
}
export interface ModelRouteHistory {
  readonly mode: ModelSpeedMode;
  readonly profile: string;
  readonly successes: number;
  readonly failures: number;
  readonly averageMs: number;
}
export type ModelRoutingPolicy = "auto" | "manual";
export interface ModelRoutingConfig {
  readonly mode?: ModelRoutingPolicy;
  readonly useEvaluations?: boolean;
  readonly taskTiers?: Readonly<Partial<Record<CodingTaskCategory, ModelSpeedMode>>>;
  readonly profiles: Readonly<Partial<Record<ModelSpeedMode, string | readonly string[]>>>;
  readonly budget: { readonly maxTokens?: number; readonly maxCostUsd?: number; readonly maxDurationMs?: number };
}

const GREETING = /^(?:hi|hello|hey|howdy|good\s+(?:morning|afternoon|evening)|你好|您好|嗨|哈喽|早上好|早安|下午好|晚上好|晚安)[\s,!.?。！？~～]*$/iu;
const COMPLEX = /\b(refactor|rewrite|migration|migrate|architecture|security|concurrency|concurrent|race\s+condition|deadlock|debug|diagnos(?:e|is|tic|tics|ing)|failing\s+tests?|regression|multi[- ]?file|redesign|performance|benchmark|dependency|upgrade)\b|重构|迁移|架构|安全|并发|竞态|死锁|调试|诊断|失败测试|回归|多文件|重设计|性能|依赖|升级/iu;

const TEXT_TASK = /^(?:please\s+)?(?:translate|summari[sz]e|proofread|rephrase)\b|^(?:请|帮我)?(?:翻译|总结|润色|改写|把.{0,20}翻译)/iu;
const MIXED_TASK = /\b(?:and|then|implement|change|modify|fix|run|execute|deploy|build)\b|然后|并且|并[修执运]|修改|运行|实现|部署|执行|修复|写入|代码块|```/iu;

export function classifyPromptRoute(prompt: string): ModelRouteDecision {
  const normalized = prompt.normalize("NFKC").trim();
  if (GREETING.test(normalized)) return { mode: "fast", reason: "greeting" };
  if (normalized.length > 16_384) return { mode: "deep", reason: "large-request" };
  if (COMPLEX.test(normalized)) return { mode: "deep", reason: "complex" };
  if (normalized.length <= 500 && TEXT_TASK.test(normalized) && !MIXED_TASK.test(normalized)) {
    return { mode: "fast", reason: "short-text" };
  }
  return { mode: "balanced", reason: "standard" };
}

export class ModelRoutingController {
  private policy: ModelRoutingPolicy = "auto";
  private manualMode: ModelSpeedMode;
  private last?: AdaptiveRouteDecision;
  constructor(
    private readonly speed: ModelSpeedModeController = new ModelSpeedModeController(),
    private readonly taskTiers?: ModelRoutingConfig["taskTiers"],
  ) {
    this.manualMode = speed.mode;
  }
  get mode(): ModelRoutingPolicy { return this.policy; }
  get currentMode(): ModelSpeedMode { return this.speed.mode; }
  setAutoMode(): void { this.policy = "auto"; }
  setManualMode(mode: ModelSpeedMode): void { this.policy = "manual"; this.manualMode = mode; this.speed.setMode(mode); }
  inspect(prompt: string): ModelRouteDecision {
    if (this.policy === "manual") return { mode: this.manualMode, reason: "manual" };
    const task = this.taskTiers && codingTaskCategory(prompt);
    const mode = task && this.taskTiers?.[task];
    if (task && mode) return { mode, task, reason: "task-tier" };
    return classifyPromptRoute(prompt);
  }
  select(prompt: string): ModelRouteDecision {
    const decision = this.inspect(prompt);
    if (this.policy === "auto") this.speed.setMode(decision.mode);
    return decision;
  }
  withRoute<T>(route: AdaptiveRouteDecision, work: () => T): T {
    this.last = route;
    return this.speed.withMode(route.mode, work);
  }
  describe(): string {
    const last = this.last ? ` · last=${this.last.reason}/${this.last.selection}` : "";
    return `Routing: ${this.policy} · mode=${this.speed.mode}${last}`;
  }
}

export function resolveModelRoutingConfig(input: unknown): ModelRoutingConfig {
  const raw = isRecord(input) && isRecord(input.routing) ? input.routing : input;
  if (raw === undefined) return { profiles: {}, budget: {} };
  if (!isRecord(raw)) throw new Error("routing configuration must be an object");
  const mode = raw.mode === undefined ? undefined : raw.mode === "auto" || raw.mode === "manual" ? raw.mode : invalid("routing mode");
  const useEvaluations = raw.useEvaluations;
  if (useEvaluations !== undefined && typeof useEvaluations !== "boolean") invalid("routing useEvaluations");
  const profiles: Partial<Record<ModelSpeedMode, string | readonly string[]>> = {};
  if (raw.profiles !== undefined) {
    if (!isRecord(raw.profiles)) throw new Error("routing profiles must be an object");
    for (const tier of ["fast", "balanced", "deep"] as const) {
      const value = raw.profiles[tier];
      if (value === undefined) continue;
      const names = Array.isArray(value) ? value : [value];
      if (names.length === 0 || names.length > 8) throw new Error("routing profile count is invalid");
      const unique = new Set<string>();
      for (const name of names) {
        if (typeof name !== "string" || !name.trim() || name.length > 128 || /[\x00-\x1f\x7f-\x9f]/u.test(name)
          || unique.has(name.trim())) throw new Error("routing profile is invalid");
        unique.add(name.trim());
      }
      profiles[tier] = typeof value === "string" ? value.trim() : [...unique];
    }
    if (Object.keys(raw.profiles).some((key) => !["fast", "balanced", "deep"].includes(key))) throw new Error("routing profiles contain an unknown field");
  }
  const taskTiers: Partial<Record<CodingTaskCategory, ModelSpeedMode>> = {};
  if (raw.taskTiers !== undefined) {
    if (!isRecord(raw.taskTiers)) invalid("routing taskTiers");
    for (const [category, tier] of Object.entries(raw.taskTiers)) {
      if ((category !== "bugfix" && category !== "feature" && category !== "refactor")
        || (tier !== "fast" && tier !== "balanced" && tier !== "deep") || !profiles[tier]) invalid("routing task tier");
      taskTiers[category] = tier;
    }
  }
  const budget: ModelRoutingConfig["budget"] = {};
  if (raw.budget !== undefined) {
    if (!isRecord(raw.budget)) throw new Error("routing budget must be an object");
    for (const key of ["maxTokens", "maxDurationMs"] as const) {
      const value = raw.budget[key];
      if (value !== undefined) { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`routing budget ${key} is invalid`); (budget as Record<string, number>)[key] = value; }
    }
    const maxCostUsd = raw.budget.maxCostUsd;
    if (maxCostUsd !== undefined) { if (typeof maxCostUsd !== "number" || !Number.isFinite(maxCostUsd) || maxCostUsd < 0) throw new Error("routing budget maxCostUsd is invalid"); (budget as { maxCostUsd?: number }).maxCostUsd = maxCostUsd; }
    if (Object.keys(raw.budget).some((key) => !["maxTokens", "maxDurationMs", "maxCostUsd"].includes(key))) throw new Error("routing budget contains an unknown field");
  }
  return {
    ...(mode === undefined ? {} : { mode }), ...(useEvaluations === undefined ? {} : { useEvaluations }),
    ...(Object.keys(taskTiers).length ? { taskTiers } : {}), profiles, budget,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function invalid(label: string): never { throw new Error(`${label} is invalid`); }

type ProfileSource = ModelProvider | { readonly id?: ModelProvider["id"]; readonly model: string; readonly create: () => ModelProvider };

export interface AdaptiveModelProviderOptions {
  readonly initial: ModelProvider;
  readonly controller: ModelRoutingController;
  readonly profiles?: ModelRoutingConfig["profiles"];
  readonly resolveProfile?: (name: string) => ProfileSource | undefined;
  /** Explicit user model overrides take precedence over all profile mappings. */
  readonly explicit?: boolean;
  readonly budget?: SessionModelBudget;
  readonly readEvaluations?: EvaluationReader;
  readonly onRoute?: (decision: AdaptiveRouteDecision) => void;
  /** Legacy speed-only adapter, used when no profile is mapped. */
  readonly getProvider?: (mode: ModelSpeedMode, policy: ModelRoutingPolicy, previous: ModelProvider) => ModelProvider;
}

interface Route {
  readonly decision: AdaptiveRouteDecision;
  readonly provider: ModelProvider;
}

interface Turn extends Route {
  elapsed: number;
  closed?: boolean;
  outcome?: "success" | "failure" | "cancelled";
}

interface Observation { readonly success: boolean; readonly duration: number; }

export class AdaptiveModelProvider implements ModelProvider {
  private active: ModelProvider;
  private readonly turns = new AsyncLocalStorage<Turn>();
  private readonly profiles: ModelRoutingConfig["profiles"];
  private readonly observations = new Map<string, Observation[]>();
  private readEvaluations?: EvaluationReader;

  constructor(private readonly options: AdaptiveModelProviderOptions) {
    this.active = options.initial;
    this.readEvaluations = options.readEvaluations;
    this.profiles = resolveModelRoutingConfig({ profiles: options.profiles }).profiles;
  }

  private get turn() {
    const current = this.turns.getStore();
    return current?.closed ? undefined : current;
  }
  get id() { return (this.turn?.provider ?? this.active).id; }
  get model() { return (this.turn?.provider ?? this.active).model; }
  get useEvaluations() { return this.readEvaluations !== undefined; }
  setEvaluationReader(reader?: EvaluationReader): void { this.readEvaluations = reader; }

  /** Resolve a hypothetical next turn with no provider call, observable selection or usage reservation. */
  async preview(prompt: string) {
    if (!prompt.trim() || prompt.length > 65_536) throw new Error("Invalid routing preview");
    const { provider, decision } = await this.choose(prompt, true);
    this.options.budget?.canStart(provider.model);
    const { input, output } = this.estimateTokens(prompt, decision);
    return {
      decision, provider: provider.id, model: provider.model,
      estimatedRequestCostUsd: this.options.budget?.estimate(provider.model, input, output) ?? null,
    };
  }

  history(): readonly ModelRouteHistory[] {
    return [...this.observations].map(([key, samples]) => {
      const boundary = key.indexOf(":");
      const successes = samples.filter(sample => sample.success).length;
      return {
        mode: key.slice(0, boundary) as ModelSpeedMode, profile: key.slice(boundary + 1),
        successes, failures: samples.length - successes,
        averageMs: Math.round(samples.reduce((sum, sample) => sum + sample.duration, 0) / samples.length),
      };
    });
  }

  /** One selection for a whole user turn, including summaries, tool calls and parallel advisors. */
  async withTurn<T>(prompt: string, work: () => Promise<T>): Promise<T> {
    if (this.turn) return work();
    const turn: Turn = { ...await this.choose(prompt), elapsed: 0 };
    this.active = turn.provider;
    return this.turns.run(turn, () => this.options.controller.withRoute(turn.decision, async () => {
      try {
        try { this.options.onRoute?.({ ...turn.decision }); } catch { /* Observability is best effort. */ }
        return await work();
      } finally {
        // Deferred callbacks can inherit this async context after the caller has finished.
        turn.closed = true;
        const { profile, mode } = turn.decision;
        if (profile && turn.outcome && turn.outcome !== "cancelled") {
          const key = mode + ":" + profile;
          const samples = this.observations.get(key) ?? [];
          samples.push({ success: turn.outcome === "success", duration: turn.elapsed });
          if (samples.length > 32) samples.shift();
          this.observations.set(key, samples);
        }
      }
    }));
  }

  chat(messages: readonly ChatMessage[], options?: ChatOptions): Promise<ChatCompletion> {
    return this.invoke("chat", messages, options);
  }

  streamChat(messages: readonly ChatMessage[], options?: ChatStreamOptions): Promise<ChatCompletion> {
    return this.invoke("streamChat", messages, options);
  }

  private async invoke(method: "chat" | "streamChat", messages: readonly ChatMessage[], options?: ChatStreamOptions): Promise<ChatCompletion> {
    options?.signal?.throwIfAborted();
    const turn = this.turn;
    if (!turn) {
      const prompt = [...messages].reverse().find(message => message.role === "user")?.content;
      if (prompt === undefined) return this.call(this.active, method, messages, options);
      return this.withTurn(prompt, () => this.invoke(method, messages, options));
    }
    const started = Date.now();
    const primary = turn.provider.id + "/" + turn.provider.model;
    let streamedText = false;
    const forward = options?.onToken;
    const outgoing = method === "streamChat" && forward ? {
      ...options, onToken(token: string) {
        streamedText ||= token.trim().length > 0;
        forward(token);
      },
    } : options;
    try {
      const result = await this.call(turn.provider, method, messages, outgoing);
      options?.signal?.throwIfAborted();
      // Exhausting the output allowance on reasoning alone leaves the caller without an answer.
      // Record that for future turns. Never replay or replace the response in this one.
      const usable = streamedText || !!result.content?.trim() || !!result.toolCalls?.length;
      const switched = primary !== turn.provider.id + "/" + turn.provider.model;
      if ((!usable || switched) && turn.outcome !== "cancelled") turn.outcome = "failure";
      else turn.outcome ??= "success";
      return result;
    } catch (error) {
      if (options?.signal?.aborted || (error instanceof Error && error.name === "AbortError")) turn.outcome = "cancelled";
      else if (!(error instanceof BudgetRefusal) && turn.outcome !== "cancelled") turn.outcome = "failure";
      throw error;
    } finally {
      turn.elapsed += Math.max(0, Date.now() - started);
    }
  }

  private call(raw: ModelProvider, method: "chat" | "streamChat", messages: readonly ChatMessage[], options?: ChatStreamOptions) {
    const provider = this.options.budget?.wrap(raw) ?? raw;
    if (method === "streamChat" && provider.streamChat) return provider.streamChat(messages, options);
    return provider.chat(messages, options);
  }

  private async choose(prompt: string, preview = false): Promise<Route> {
    const { initial, controller, explicit, getProvider, resolveProfile, budget } = this.options;
    budget?.canStart();
    const choice = preview ? controller.inspect(prompt) : controller.select(prompt);
    const mapping = this.profiles[choice.mode];
    if (explicit || !mapping) {
      const provider = explicit ? initial : getProvider?.(choice.mode, controller.mode, this.active) ?? initial;
      budget?.canStart(provider.model);
      const { input, output } = this.estimateTokens(prompt, choice);
      budget?.checkEstimatedCost(provider.model, input, output);
      return { provider, decision: { ...choice, selection: explicit ? "explicit" : "default" } };
    }
    const names = typeof mapping === "string" ? [mapping] : mapping;
    const manual = controller.mode === "manual";
    const candidates = (manual ? names.slice(0, 1) : names).flatMap(profile => {
      try {
        const source = resolveProfile?.(profile);
        return source ? [{ profile, source }] : [];
      } catch {
        return [];
      }
    });
    if (!candidates.length) throw new Error("No configured routing profile is available");
    const reader = manual ? undefined : this.readEvaluations;
    const eligible = this.eligible(candidates, choice, prompt);
    let ranked = eligible.ranked;
    let selection: AdaptiveRouteDecision["selection"] = eligible.selection;
    const category = reader && comparable(ranked) ? choice.task ?? codingTaskCategory(prompt) : undefined;
    let evaluation: RouteEvaluation | undefined;
    if (reader && category) {
      let matches: readonly EvaluationMatch[] = [];
      try { matches = await reader(category, choice.mode); }
      catch { /* An unreadable local history must not block normal routing. */ }
      // A concurrent turn may have spent part of the budget or changed observed reliability during I/O.
      ({ ranked, selection } = this.eligible(candidates, choice, prompt));
      if (comparable(ranked)) {
        evaluation = compareEvaluations(category, ranked.map(row => row.label!), matches);
        const winner = evaluation.winner;
        if (winner) {
          ranked = ranked.filter(row => row.label === winner);
          selection = "evaluation";
        }
      }
    }
    for (const key of ["cost", "latency"] as const) {
      const best = Math.min(...ranked.map(row => row[key]));
      const winners = ranked.filter(row => row[key] === best);
      if (winners.length < ranked.length && !evaluation?.winner) selection = key === "cost" ? "price" : "latency";
      ranked = winners;
    }
    const selected = ranked[0]!;
    const provider = "create" in selected.source ? selected.source.create() : selected.source;
    budget?.canStart(provider.model);
    return { provider, decision: { ...choice, profile: selected.profile, selection: manual ? "manual" : selection,
      ...(evaluation ? { evaluation } : {}) } };
  }

  private estimateTokens(prompt: string, decision: ModelRouteDecision, state = this.options.budget?.snapshot()) {
    const tokensLeft = state?.limits.maxTokens === undefined ? Infinity : state.limits.maxTokens - state.tokens;
    const input = Math.max(1, Math.ceil(Buffer.byteLength(prompt, "utf8") / 4));
    // A lower effort setting for code does not imply a shorter answer.
    const sizes = { fast: 64, balanced: 512, deep: 2048 };
    const expected = decision.task ? Math.max(sizes[decision.mode], sizes[classifyPromptRoute(prompt).mode], sizes.balanced)
      : sizes[decision.mode];
    const output = Math.max(1, Math.min(expected, tokensLeft - input));
    return { input, output };
  }

  private eligible(candidates: readonly { profile: string; source: ProfileSource }[], choice: ModelRouteDecision, prompt: string) {
    const { mode } = choice;
    let selection: AdaptiveRouteDecision["selection"] = "configured";
    const budget = this.options.budget;
    const state = budget?.snapshot();
    const dollarsLeft = state?.limits.maxCostUsd === undefined ? Infinity : state.limits.maxCostUsd - state.estimatedCostUsd;
    const { input, output } = this.estimateTokens(prompt, choice, state);
    const history = this.history();
    let ranked = candidates.map(candidate => {
      const stats = history.find(row => row.mode === mode && row.profile === candidate.profile);
      const cost = budget?.estimate(candidate.source.model, input, output);
      return {
        ...candidate, cost: cost ?? Infinity,
        label: candidate.source.id ? candidate.source.id + "/" + candidate.source.model : undefined,
        risk: stats ? stats.failures / (stats.successes + stats.failures + 1) : 0,
        // A slow observed request may give an equally priced, untried peer a turn.
        latency: stats?.averageMs ?? { fast: 1_500, balanced: 5_000, deep: 15_000 }[mode],
      };
    });
    if (Number.isFinite(dollarsLeft)) {
      const within = ranked.filter(candidate => candidate.cost <= dollarsLeft);
      if (!within.length) {
        if (ranked.every(candidate => candidate.cost === Infinity)) throw new BudgetRefusal("Routing budget requires configured pricing");
        throw new BudgetRefusal("Estimated cost budget exceeded for this routing tier");
      }
      if (within.length !== ranked.length) selection = "budget";
      ranked = within;
    }
    const risk = Math.min(...ranked.map(row => row.risk));
    const reliable = ranked.filter(row => row.risk === risk);
    if (reliable.length < ranked.length) selection = "history";
    return { ranked: reliable, selection };
  }
}

function comparable(rows: readonly { label?: string }[]): boolean {
  return rows.every(row => row.label) && new Set(rows.map(row => row.label)).size > 1;
}
