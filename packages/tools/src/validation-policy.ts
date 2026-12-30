export const VALIDATION_POLICIES = ["fast", "default", "strict"] as const;
export type ValidationPolicy = (typeof VALIDATION_POLICIES)[number];

export interface ValidationPolicyConfig {
  readonly policy: ValidationPolicy;
}

/** The only validation-related settings accepted from a host config file. */
export interface ValidationPolicySettings {
  readonly validation?: ValidationPolicyConfig;
  /** Backward-compatible flat spelling for hosts that prefer scalar settings. */
  readonly validationPolicy?: ValidationPolicy;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a policy name and rejects any value outside the code-defined set. */
export function parseValidationPolicy(value: unknown): ValidationPolicy {
  if (typeof value !== "string") {
    throw new Error("validation policy must be one of: fast, default, strict");
  }
  const normalized = value.trim().toLowerCase();
  if ((VALIDATION_POLICIES as readonly string[]).includes(normalized)) {
    return normalized as ValidationPolicy;
  }
  throw new Error(`unknown validation policy '${value}'. Use fast, default, or strict`);
}

/**
 * Normalizes the validation portion of a host config. The nested object is
 * intentionally allowlisted: no executable, shell, args, cwd, diff, or check
 * definition can enter the planner through configuration.
 */
export function normalizeValidationPolicySettings(input: unknown): ValidationPolicySettings {
  if (!isRecord(input)) {
    return {};
  }

  let validation: ValidationPolicyConfig | undefined;
  if (Object.prototype.hasOwnProperty.call(input, "validation")) {
    const raw = input.validation;
    if (!isRecord(raw)) {
      throw new Error("validation config must be an object containing only policy");
    }
    const unsupported = Object.keys(raw).filter((key) => key !== "policy");
    if (unsupported.length > 0) {
      throw new Error(
        `validation config only supports policy; unsupported fields: ${unsupported.join(", ")}`
      );
    }
    if (!Object.prototype.hasOwnProperty.call(raw, "policy")) {
      throw new Error("validation config requires a policy name");
    }
    validation = { policy: parseValidationPolicy(raw.policy) };
  }

  let validationPolicy: ValidationPolicy | undefined;
  if (Object.prototype.hasOwnProperty.call(input, "validationPolicy")) {
    validationPolicy = parseValidationPolicy(input.validationPolicy);
  }

  if (validation && validationPolicy && validation.policy !== validationPolicy) {
    throw new Error("validation and validationPolicy must select the same policy");
  }

  return {
    ...(validation === undefined ? {} : { validation }),
    ...(validationPolicy === undefined ? {} : { validationPolicy }),
  };
}

/** Resolves environment, flat config, nested config, then the safe default. */
export function resolveValidationPolicy(
  settings: ValidationPolicySettings | undefined = {},
  env: Readonly<Record<string, string | undefined>> = process.env
): ValidationPolicy {
  const fromEnv = env.DEV_AGENT_VALIDATION_POLICY;
  if (fromEnv !== undefined) {
    return parseValidationPolicy(fromEnv);
  }
  const normalized = normalizeValidationPolicySettings(settings);
  return normalized.validationPolicy ?? normalized.validation?.policy ?? "default";
}
