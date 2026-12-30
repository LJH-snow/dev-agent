import { createRequire } from "node:module";
import type * as TypeScript from "typescript";

let cached: typeof TypeScript | undefined;

/**
 * TypeScript's compiler module is large. Most code-intelligence entry points
 * (ignore matching, status, JSON index checks) never parse a TypeScript file,
 * so load the compiler only on first use.
 */
export function loadTypeScript(): typeof TypeScript {
  cached ??= createRequire(import.meta.url)("typescript") as typeof TypeScript;
  return cached;
}
