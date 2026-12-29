import { createAnthropicProvider } from "./anthropic.js";
import { createGeminiProvider } from "./gemini.js";
import { createOllamaProvider } from "./ollama.js";
import { createOpenAIProvider } from "./openai.js";
import type { ModelSelection } from "./model-profiles.js";
import type { ModelProvider, ModelProviderId, ProviderConfig } from "./types.js";

type ProviderSettings = Partial<Pick<ProviderConfig, "model" | "apiKey" | "baseUrl">> & { readonly enabled?: boolean };
export interface ProviderConnectionConfig {
  readonly providers?: Partial<Record<ModelProviderId, ProviderSettings>>;
  readonly baseUrls?: Partial<Record<ModelProviderId, string>>;
  readonly apiKeys?: Partial<Record<ModelProviderId, string>>;
}

const defaults: Record<ModelProviderId, string> = {
  ollama: "qwen3:4b-instruct",
  openai: "gpt-4o-mini",
  anthropic: "claude-sonnet-4-20250514",
  gemini: "gemini-2.0-flash",
};

function firstNonEmpty(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
}

/** Resolve connections identically in chat, route previews and fixed-model comparisons.
 * The caller only receives a local client. Connection details stay out of routing metadata.
 */
export function createConfiguredProvider(
  selection: ModelSelection, config: ProviderConnectionConfig, fallbackModel?: string,
): ModelProvider {
  const id = selection.provider;
  const settings = config.providers?.[id];
  if (settings?.enabled === false) throw new Error("The selected model provider is disabled.");
  const model = selection.model ?? settings?.model ?? fallbackModel ?? defaults[id];
  const prefix = id.toUpperCase();
  const baseUrl = firstNonEmpty(
    process.env["DEV_AGENT_" + prefix + "_BASE_URL"], process.env[prefix + "_BASE_URL"],
    settings?.baseUrl, config.baseUrls?.[id],
  );
  if (id === "ollama") return createOllamaProvider({ model, baseUrl });
  const apiKey = firstNonEmpty(
    process.env[prefix + "_API_KEY"], process.env["DEV_AGENT_" + prefix + "_API_KEY"],
    settings?.apiKey, config.apiKeys?.[id],
  );
  if (!apiKey) throw new Error(prefix + "_API_KEY is required for the " + id + " provider");
  if (id === "openai") return createOpenAIProvider({ model, baseUrl, apiKey });
  if (id === "anthropic") return createAnthropicProvider({ model, baseUrl, apiKey });
  if (id === "gemini") return createGeminiProvider({ model, baseUrl, apiKey });
  throw new Error("Unsupported model provider.");
}
