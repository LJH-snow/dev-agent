import type { ChatCompletion, ChatMessage, ChatStreamOptions, ChatUsage, ModelProvider } from "./types.js";
import { estimateCost, type PriceTable } from "./pricing.js";

export interface SessionModelBudgetLimits {
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  readonly maxDurationMs?: number;
}

export interface SessionModelBudgetSnapshot {
  readonly requests: number;
  readonly tokens: number;
  readonly estimatedCostUsd: number;
  readonly durationMs: number;
  readonly unknownUsageRequests: number;
  readonly unpricedRequests: number;
  readonly limits: SessionModelBudgetLimits;
}

type LimitKey = keyof SessionModelBudgetLimits;

/** A local refusal carries no signal about the health of a provider. */
export class BudgetRefusal extends Error {}

// Fallback providers share a single reservation. Keep the guard out of provider
// request payloads and scope it to this budget's per-request AbortSignal.
const fallbackGuards = new WeakMap<AbortSignal, (model: string) => void>();

export function checkFallbackBudget(signal: AbortSignal | undefined, model: string): void {
  signal?.throwIfAborted();
  if (signal) fallbackGuards.get(signal)?.(model);
}

/**
 * A process-local ledger for provider calls. It is deliberately independent
 * from session transcript memory: prompts, outputs, and tool payloads never
 * enter this object.
 */
export class SessionModelBudget {
  private limits: SessionModelBudgetLimits;
  private readonly prices: PriceTable | undefined;
  private readonly startedAt = Date.now();
  private requests = 0;
  private tokens = 0;
  private estimatedCostUsd = 0;
  private unknownUsageRequests = 0;
  private unpricedRequests = 0;
  private activeRequests = 0;

  constructor(limits: SessionModelBudgetLimits = {}, prices?: PriceTable) {
    this.limits = validateLimits(limits);
    this.prices = prices;
  }

  wrap(provider: ModelProvider): ModelProvider {
    const budget = this;
    return {
      get id() { return provider.id; },
      get model() { return provider.model; },
      chat(messages, options) {
        return budget.run(provider, "chat", messages, options);
      },
      ...(typeof provider.streamChat === "function"
        ? { streamChat: (messages: readonly ChatMessage[], options?: ChatStreamOptions) => budget.run(provider, "streamChat", messages, options) }
        : {}),
    };
  }

  snapshot(): SessionModelBudgetSnapshot {
    return {
      requests: this.requests,
      tokens: this.tokens,
      estimatedCostUsd: this.estimatedCostUsd,
      durationMs: Math.max(0, Date.now() - this.startedAt),
      unknownUsageRequests: this.unknownUsageRequests,
      unpricedRequests: this.unpricedRequests,
      limits: { ...this.limits },
    };
  }

  setLimit(key: LimitKey, value: number | undefined): void {
    this.limits = validateLimits({ ...this.limits, [key]: value });
  }

  canStart(model?: string): void {
    this.checkLimits(model);
    if (this.limits.maxTokens !== undefined && this.activeRequests > 0) {
      throw new BudgetRefusal("token budget is reserved by an in-flight request");
    }
    if (this.limits.maxCostUsd !== undefined && this.activeRequests > 0) {
      throw new BudgetRefusal("cost budget is reserved by an in-flight request");
    }
  }

  /** Checks pricing and the remaining cost budget before an estimated call. */
  checkEstimatedCost(model: string, promptTokens: number, completionTokens: number): void {
    if (this.limits.maxCostUsd === undefined) return;
    this.checkLimits(model);
    const estimate = this.estimate(model, Math.max(1, Math.ceil(promptTokens)), Math.max(0, Math.ceil(completionTokens)));
    if (estimate === undefined) {
      throw new BudgetRefusal("unpriced usage: pricing is required for the configured cost budget");
    }
    if (this.estimatedCostUsd + estimate > this.limits.maxCostUsd) {
      throw new BudgetRefusal("Estimated cost budget exceeded for this model");
    }
  }

  private checkEstimatedCall(model: string, messages: readonly ChatMessage[], maxTokens?: number): void {
    if (this.limits.maxCostUsd === undefined) return;
    const promptBytes = messages.reduce((total, message) => {
      const content = typeof message.content === "string" ? message.content : "";
      return total + Buffer.byteLength(content, "utf8");
    }, 0);
    const promptTokens = Math.max(1, Math.ceil(promptBytes / 4));
    this.checkEstimatedCost(model, promptTokens, maxTokens ?? 512);
  }

  private checkLimits(model?: string): void {
    const elapsed = Math.max(0, Date.now() - this.startedAt);
    if (this.limits.maxDurationMs !== undefined && elapsed >= this.limits.maxDurationMs) {
      throw new BudgetRefusal("time budget exceeded");
    }
    if (this.limits.maxTokens !== undefined && this.tokens >= this.limits.maxTokens) {
      throw new BudgetRefusal("token budget exceeded");
    }
    if (this.limits.maxCostUsd !== undefined && model !== undefined && this.estimate(model, 1, 1) === undefined) {
      throw new BudgetRefusal("unpriced usage: pricing is required for the configured cost budget");
    }
    if (this.limits.maxCostUsd !== undefined && this.estimatedCostUsd >= this.limits.maxCostUsd) {
      throw new BudgetRefusal("cost budget exceeded");
    }
    if (this.unknownUsageRequests > 0 && (this.limits.maxTokens !== undefined || this.limits.maxCostUsd !== undefined)) {
      throw new BudgetRefusal("unknown usage prevents safe token or cost budgeting");
    }
    if (this.unpricedRequests > 0 && this.limits.maxCostUsd !== undefined) {
      throw new BudgetRefusal("unpriced usage prevents safe cost budgeting; pricing is required");
    }
  }

  estimate(model: string, promptTokens: number, completionTokens: number): number | undefined {
    return estimateCost({ promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }, model, this.prices);
  }

  private async run(
    provider: ModelProvider,
    method: "chat" | "streamChat",
    messages: readonly ChatMessage[],
    options?: ChatStreamOptions,
  ): Promise<ChatCompletion> {
    if (options?.signal?.aborted) {
      throw abortError(options.signal.reason);
    }
    this.canStart(provider.model);
    this.requests += 1;
    this.activeRequests += 1;
    const remainingTokens = this.limits.maxTokens === undefined
      ? undefined
      : Math.max(0, this.limits.maxTokens - this.tokens);
    const requestedTokens = options?.maxTokens;
    const maxTokens = remainingTokens === undefined
      ? requestedTokens
      : requestedTokens === undefined ? remainingTokens : Math.min(requestedTokens, remainingTokens);
    const durationRemaining = this.limits.maxDurationMs === undefined
      ? undefined
      : Math.max(0, this.limits.maxDurationMs - (Date.now() - this.startedAt));
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abortFromCaller = (): void => controller.abort(options?.signal?.reason);
    if (options?.signal) {
      if (options.signal.aborted) abortFromCaller();
      else options.signal.addEventListener("abort", abortFromCaller, { once: true });
    }
    if (durationRemaining !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error("time budget exceeded"));
      }, durationRemaining);
      timer.unref?.();
    }
    let completed = false;
    const forward = (emit: (value: string) => void) => (value: string) => {
      if (!completed && !controller.signal.aborted) emit(value);
    };
    const callOptions: ChatStreamOptions = {
      ...(options ?? {}),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(options?.onToken ? { onToken: forward(options.onToken) } : {}),
      ...(options?.onReasoning ? { onReasoning: forward(options.onReasoning) } : {}),
      signal: controller.signal,
    };
    fallbackGuards.set(controller.signal, model => this.checkEstimatedCall(model, messages, maxTokens));
    try {
      const result = method === "streamChat" && typeof provider.streamChat === "function"
        ? await provider.streamChat(messages, callOptions)
        : await provider.chat(messages, callOptions);
      completed = true;
      const usage = normalizeUsage(result.usage);
      if (usage === undefined) {
        this.unknownUsageRequests += 1;
        if (this.limits.maxCostUsd !== undefined) {
          throw new BudgetRefusal("unknown usage prevents safe cost budgeting");
        }
      } else {
        this.tokens += usage.totalTokens;
        const cost = estimateCost(usage, provider.model, this.prices);
        if (cost === undefined) {
          this.unpricedRequests += 1;
          if (this.limits.maxCostUsd !== undefined) {
            throw new BudgetRefusal("unpriced usage prevents safe cost budgeting; pricing is required");
          }
        } else {
          this.estimatedCostUsd += cost;
        }
      }
      controller.signal.throwIfAborted();
      if (requestedTokens !== undefined && maxTokens !== undefined && maxTokens < requestedTokens
        && usage && usage.completionTokens >= maxTokens) return { ...result, budgetOutputLimitReached: true };
      return result;
    } catch (error) {
      if (timedOut) throw new BudgetRefusal("time budget exceeded");
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (error instanceof BudgetRefusal) throw error;
      if (!completed && method === "streamChat") {
        this.unknownUsageRequests += 1;
      }
      throw error;
    } finally {
      completed = true;
      fallbackGuards.delete(controller.signal);
      if (timer !== undefined) clearTimeout(timer);
      options?.signal?.removeEventListener("abort", abortFromCaller);
      this.activeRequests = Math.max(0, this.activeRequests - 1);
    }
  }
}

function validateLimits(limits: SessionModelBudgetLimits): SessionModelBudgetLimits {
  const result: { maxTokens?: number; maxCostUsd?: number; maxDurationMs?: number } = {};
  for (const key of ["maxTokens", "maxDurationMs"] as const) {
    const value = limits[key];
    if (value !== undefined) {
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${key} must be a non-negative integer`);
      (result as Record<string, number>)[key] = value;
    }
  }
  if (limits.maxCostUsd !== undefined) {
    if (!Number.isFinite(limits.maxCostUsd) || limits.maxCostUsd < 0) throw new Error("maxCostUsd must be a non-negative number");
    result.maxCostUsd = limits.maxCostUsd;
  }
  return result;
}

function normalizeUsage(usage: ChatUsage | undefined): ChatUsage | undefined {
  if (!usage || !Number.isFinite(usage.promptTokens) || usage.promptTokens < 0 ||
      !Number.isFinite(usage.completionTokens) || usage.completionTokens < 0 ||
      !Number.isFinite(usage.totalTokens) || usage.totalTokens < 0) return undefined;
  return { ...usage, totalTokens: Math.max(usage.totalTokens, usage.promptTokens + usage.completionTokens) };
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}
