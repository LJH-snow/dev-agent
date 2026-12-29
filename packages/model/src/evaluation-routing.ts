import type { ModelSpeedMode } from "./speed-mode.js";

export type CodingTaskCategory = "bugfix" | "feature" | "refactor";
interface EvaluationScore {
  /** Exact provider/model pair. Profile aliases may change between runs. */
  readonly label: string;
  /** A transport or sandbox failure leaves the comparison unscored. */
  readonly passed: number | null;
}
export interface EvaluationMatch {
  readonly runId: string;
  readonly updatedAt: string;
  readonly total: number;
  readonly left: EvaluationScore;
  readonly right: EvaluationScore;
  readonly outputLimited?: boolean;
}

/** Returns complete same-effort comparisons in newest-first order. No prompt or answer is passed. */
export type EvaluationReader = (category: CodingTaskCategory, tier: ModelSpeedMode) => Promise<readonly EvaluationMatch[]>;

export interface RouteEvaluation {
  readonly category: CodingTaskCategory;
  readonly status: "selected" | "insufficient" | "unjudged" | "tie" | "conflict";
  readonly winner?: string;
  /** A two-model comparison may be relevant even when it cannot choose the route. */
  readonly reference?: { readonly runId: string; readonly outputLimited: boolean };
  readonly comparisons: readonly {
    readonly runId: string;
    readonly updatedAt: string;
    readonly opponent: string;
    readonly passed: number;
    readonly otherPassed: number;
    readonly total: number;
  }[];
}

// Deliberately conservative. Do not classify quoted code, explanations or mixed assignments as a coding benchmark.
const DISCUSSION_OR_TEXT = [
  /^(?:how|what|why|when|where|which|should|is|are|does|can i|tell me|explain|describe|discuss|review|compare|plan|summari[sz]e|translate|document|analy[sz]e|proofread)\b/iu,
  /\b(?:typos?|readme|documentation|docs?|plan|proposal|e-?mail|paragraph|essay|article)\b/iu,
  /\b(?:do not|don't|without|never)\s+(?:fix|implement|add|refactor|rewrite)\b/iu,
  /^(?:请问|分析|总结|评审|审查|检查|规划|计划|记录|翻译|润色|介绍|讨论|比较|把.{0,32}翻译)/u,
  /怎么|如何|为什么|什么|哪些|是否|解释|说明一下|不要|不必|无需|暂不|只读|文档|错别字|邮件|方案|建议.{0,8}吗/u,
];
const BUG_FIX = /\b(?:fix(?:es|ing)?|bugfix|hotfix|repair|(?:resolve|patch|correct)\b.{0,48}\b(?:bug|issue|crash|errors?|failure|regression))\b|修复|修正|修好|解决.{0,32}(?:问题|错误|故障|崩溃|异常|bug)/iu;
const NEW_FEATURE = [
  /\b(?:implement|develop|add support for|build (?:a|an|the))\b/iu,
  /\b(?:add|create|extend|support)\b.{0,64}\b(?:api|endpoint|feature|function|filter|pagination|search|export|import|support|command|button|route|mode|component|field|option|validation|tests?|flag|handler|login)\b/iu,
  /实现|新增|开发|(?:添加|增加|支持|扩展).{0,32}(?:功能|接口|筛选|导出|按钮|组件|模式|字段|选项|命令|测试|校验|分页|搜索|登录|API)/iu,
];
const REFACTOR = /\b(?:refactor(?:ing)?|restructure|rewrite)\b|重构|改造|重写/iu;

export function codingTaskCategory(prompt: string): CodingTaskCategory | undefined {
  const request = prompt.slice(0, 1024).normalize("NFKC").trim()
    .replace(/^(?:(?:please|could you|can you|would you)\s+|请(?!问)|帮我|麻烦|一下|你能)+/iu, "")
    .split(/(?:\x60{3}|\n\s*\n)/u, 1)[0]!.trim();
  if (!request || DISCUSSION_OR_TEXT.some(pattern => pattern.test(request))) return;
  const matches: CodingTaskCategory[] = [];
  if (BUG_FIX.test(request)) matches.push("bugfix");
  if (NEW_FEATURE.some(pattern => pattern.test(request))) matches.push("feature");
  if (REFACTOR.test(request)) matches.push("refactor");
  return matches.length === 1 ? matches[0] : undefined;
}

/** Every other eligible model must lose a direct comparison to the same winner. Never infer a transitive win. */
export function compareEvaluations(
  category: CodingTaskCategory, labels: readonly string[], matches: readonly EvaluationMatch[],
): RouteEvaluation {
  const wins = new Map(labels.map(label => [label, [] as RouteEvaluation["comparisons"][number][]]));
  let tied = false;
  let unjudged = false;
  const seen = new Set<string>();
  let reference: RouteEvaluation["reference"];
  for (const { left, right, runId, updatedAt, total, outputLimited } of matches) {
    if (left.label === right.label || !wins.has(left.label) || !wins.has(right.label)) continue;
    const key = JSON.stringify([left.label, right.label].sort());
    if (seen.has(key)) continue;
    seen.add(key);
    if (wins.size === 2) reference = { runId, outputLimited: outputLimited === true };
    if (left.passed === null || right.passed === null) { unjudged = true; continue; }
    if (left.passed === right.passed) { tied = true; continue; }
    const firstWon = left.passed > right.passed;
    const winner = firstWon ? left.label : right.label;
    wins.get(winner)!.push({
      runId, updatedAt, total, opponent: firstWon ? right.label : left.label,
      passed: Math.max(left.passed, right.passed), otherPassed: Math.min(left.passed, right.passed),
    });
  }
  for (const [winner, comparisons] of wins) {
    if (wins.size > 1 && comparisons.length === wins.size - 1) return { category, status: "selected", winner, comparisons };
  }
  const incomplete = seen.size < wins.size * (wins.size - 1) / 2;
  const status = incomplete ? "insufficient" : unjudged ? "unjudged" : tied ? "tie" : "conflict";
  return { category, status, ...(reference ? { reference } : {}), comparisons: [] };
}
