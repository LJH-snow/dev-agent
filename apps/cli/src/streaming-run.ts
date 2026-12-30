import { performance } from "node:perf_hooks";
import { colorize } from "./colors.js";
import { LiveAssistantRenderer } from "./tui-stream.js";
import { TuiSessionModel, type TuiRunState, type UsageSummary } from "./tui-session.js";
import { renderToolCard, safeTerminalText } from "./tui-renderer.js";
import type { AgentContext } from "@dev-agent/agent-core";

interface StreamingCallbacks {
  onToken?: (token: string, context: AgentContext) => void;
  onToolCall?: (call: { name: string; input: unknown }, context: AgentContext) => void;
  onToolResult?: (result: { name: string; output: string }, context: AgentContext) => void;
}

interface PromptComposer {
  renderPendingPrompt(): void;
  hidePendingPrompt(): void;
  isPendingPromptVisible(): boolean;
}

interface RunTiming {
  readonly firstTokenMs?: number;
  readonly totalMs: number;
}

export class StreamingRun {
  private readonly enabled: boolean;
  private readonly richUi: boolean;
  private readonly terminalWidth?: number;
  private readonly session: TuiSessionModel;
  private readonly liveAssistant?: LiveAssistantRenderer;
  private composer?: PromptComposer;
  private readonly activeToolIds = new Map<string, string[]>();
  private streamed = false;
  private thinkingVisible = false;
  private streamingStateVisible = false;
  private renderedCardId: string | undefined;
  private renderedCardLineCount = 0;
  private readonly collapsedCardIds = new Set<string>();
  private startedAt?: number;
  private firstTokenAt?: number;

  constructor(options: {
    enabled: boolean;
    richUi?: boolean;
    width?: number;
    session?: TuiSessionModel;
  }) {
    this.enabled = options.enabled;
    this.richUi = options.richUi === true;
    this.terminalWidth = options.width;
    this.session = options.session ?? new TuiSessionModel();
    this.liveAssistant = this.richUi
      ? new LiveAssistantRenderer((chunk) => this.writeRich(chunk), {
          width: options.width,
        })
      : undefined;
  }

  attachComposer(composer: PromptComposer | undefined): void {
    this.composer = composer;
  }

  withComposerHidden<T>(callback: () => T): T {
    const wasVisible = this.composer?.isPendingPromptVisible() === true;
    if (wasVisible) {
      this.composer?.hidePendingPrompt();
    }
    try {
      return callback();
    } finally {
      if (wasVisible) {
        this.composer?.renderPendingPrompt();
      }
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isRichUi(): boolean {
    return this.richUi;
  }

  width(): number | undefined {
    return this.terminalWidth;
  }

  hasStreamed(): boolean {
    return this.streamed;
  }

  state(): TuiRunState {
    return this.session.snapshot().state;
  }

  begin(): void {
    this.streamed = false;
    this.startedAt = performance.now();
    this.firstTokenAt = undefined;
    this.streamingStateVisible = false;
    this.activeToolIds.clear();
    this.renderedCardId = undefined;
    this.renderedCardLineCount = 0;
    this.session.dispatch({ type: "turn-start" });
    if (this.richUi) {
      this.thinkingVisible = true;
      this.announceState("thinking");
      this.writeRich(`${colorize("Thinking…", "dim")}\n`);
      this.showComposer();
    }
  }

  finish(
    outcome: "ready" | "error" | "interrupted" = "ready",
    usage?: UsageSummary,
    errorMessage?: string
  ): RunTiming {
    this.clearThinking();
    this.commitLive();
    if (outcome === "error") {
      this.session.dispatch({
        type: "turn-error",
        message: errorMessage ?? "agent run failed",
      });
    } else if (outcome === "interrupted") {
      this.session.dispatch({ type: "turn-interrupted", reason: errorMessage ?? "interrupted" });
    } else {
      this.session.dispatch({ type: "turn-complete", usage });
    }
    if (this.richUi) {
      this.announceState(outcome === "error" ? "error" : outcome === "interrupted" ? "interrupted" : "ready");
    }
    const finishedAt = performance.now();
    const startedAt = this.startedAt ?? finishedAt;
    return {
      firstTokenMs:
        this.firstTokenAt === undefined
          ? undefined
          : Math.max(0, this.firstTokenAt - startedAt),
      totalMs: Math.max(0, finishedAt - startedAt),
    };
  }

  commitLive(): boolean {
    if (!this.liveAssistant?.isActive()) {
      return false;
    }
    this.liveAssistant.finish();
    return true;
  }

  /** Clean up transient rich-UI state when a run is cancelled by Ctrl-C. */
  cleanup(): void {
    this.clearThinking();
    this.commitLive();
    this.renderedCardId = undefined;
    this.renderedCardLineCount = 0;
  }

  approvalRequested(tool: string, detail: string, diff?: string): string {
    const id = this.session.dispatch({
      type: "approval-request",
      tool,
      detail,
      ...(diff === undefined ? {} : { diff }),
    });
    if (this.richUi) this.renderCard(id);
    return id;
  }

  approvalResolved(tool: string, decision: string, detail: string): void {
    const existing = [...this.session.snapshot().cards]
      .reverse()
      .find((card) => card.kind === "approval" && card.name === tool && card.status === "approval");
    const approvalId = existing?.id ?? this.approvalRequested(tool, detail);
    this.session.dispatch({
      type: "approval-resolved",
      decision,
      id: approvalId,
    });
    if (this.richUi) this.renderCard(approvalId);
  }

  showLatestCard(): void {
    const card = this.latestCard();
    if (!card) {
      this.writeRich("No tool cards recorded yet.\n");
      return;
    }
    this.renderCard(card.id, { append: true });
  }

  setLatestCardCollapsed(collapsed: boolean): void {
    const card = this.latestCard();
    if (!card) {
      this.writeRich("No tool cards recorded yet.\n");
      return;
    }
    if (collapsed) {
      this.collapsedCardIds.add(card.id);
    } else {
      this.collapsedCardIds.delete(card.id);
    }
    this.renderCard(card.id, { append: true });
  }

  validationResult(status: string, summary: string): void {
    const validationId = this.session.dispatch({
      type: "validation-start",
      detail: summary,
    });
    const normalized: "passed" | "failed" | "blocked" =
      status === "passed" || status === "failed" || status === "blocked"
        ? status
        : "failed";
    if (this.richUi) this.renderCard(validationId);
    this.session.dispatch({
      type: "validation-result",
      status: normalized,
      detail: summary,
      id: validationId,
    });
    if (this.richUi) this.renderCard(validationId);
  }

  toolProgress(name: string, detail: string): void {
    const ids = this.activeToolIds.get(name);
    const id = ids?.at(-1);
    if (id !== undefined) {
      this.session.dispatch({ type: "tool-progress", id, detail });
      if (this.richUi) this.renderCard(id);
    }
  }

  private clearThinking(): boolean {
    if (!this.thinkingVisible) {
      return false;
    }
    // Thinking is rendered on its own line. Move back to it, erase it, and
    // leave the cursor at column zero for the next stable block.
    this.writeRich("\u001b[1A\u001b[2K\r");
    this.thinkingVisible = false;
    return true;
  }

  callbacks(): StreamingCallbacks {
    if (!this.enabled) {
      return {};
    }
    return {
      onToken: (token) => {
        this.clearThinking();
        this.firstTokenAt ??= performance.now();
        this.streamed = true;
        this.session.dispatch({ type: "assistant-token", text: token });
        if (this.richUi && !this.streamingStateVisible) {
          this.announceState("streaming");
          this.streamingStateVisible = true;
        }
        if (this.liveAssistant) {
          this.liveAssistant.append(token);
        } else {
          process.stdout.write(safeTerminalText(token));
        }
      },
      onToolCall: (call) => {
        const preview = previewInput(call.name, call.input);
        const toolId = this.session.dispatch({
          type: "tool-start",
          name: call.name,
          ...(preview.trim() ? { input: preview.trim() } : {}),
        });
        const ids = this.activeToolIds.get(call.name) ?? [];
        ids.push(toolId);
        this.activeToolIds.set(call.name, ids);
        const clearedThinking = this.clearThinking();
        const committedLive = this.commitLive();
        const separator = clearedThinking || committedLive ? "" : "\n";
        const line = `[tool] ${safeTerminalText(call.name)}${preview}`;
        if (this.richUi) {
          if (separator) this.writeRich(separator);
          this.renderCard(toolId);
        } else {
          process.stdout.write(`${line}\n`);
        }
      },
      onToolResult: (result) => {
        const summary = summarizeOutput(result.output);
        const ids = this.activeToolIds.get(result.name);
        const toolId = ids?.shift();
        if (ids?.length === 0) {
          this.activeToolIds.delete(result.name);
        }
        if (toolId !== undefined) {
          this.session.dispatch({
            type: "tool-finish",
            id: toolId,
            output: summary,
          });
        }
        this.clearThinking();
        this.commitLive();
        const line = `[tool-result] ${safeTerminalText(result.name)}: ${summary}`;
        if (this.richUi && toolId !== undefined) {
          this.renderCard(toolId);
        } else if (!this.richUi) {
          process.stdout.write(`${line}\n`);
        }
      },
    };
  }

  private renderCard(id: string, options: { append?: boolean } = {}): void {
    const card = this.session.snapshot().cards.find((candidate) => candidate.id === id);
    if (!card) return;

    if (!options.append && this.renderedCardId === id && this.renderedCardLineCount > 0) {
      this.writeRich(clearRenderedBlock(this.renderedCardLineCount));
    }
    const rendered = renderToolCard(card, {
      width: this.terminalWidth,
      collapsed: this.collapsedCardIds.has(id),
    });
    this.writeRich(`${rendered}\n`);

    if (options.append) return;

    const stable = card.status !== "running" && card.status !== "approval" && card.status !== "validation";
    if (stable) {
      this.renderedCardId = undefined;
      this.renderedCardLineCount = 0;
    } else {
      this.renderedCardId = id;
      this.renderedCardLineCount = rendered.split("\n").length;
    }
  }

  private latestCard() {
    return this.session.snapshot().cards.at(-1);
  }

  private announceState(state: TuiRunState): void {
    if (!this.richUi) return;
    const label = state === "ready" ? "READY / idle" : state.toUpperCase().replaceAll("-", " ");
    const color = state === "ready" ? "dim" : state === "error" ? "red" : "green";
    this.writeRich(`${colorize(`STATUS / ${label}`, color)}\n`);
  }

  private showComposer(): void {
    if (!this.composer?.isPendingPromptVisible()) {
      this.composer?.renderPendingPrompt();
    }
  }

  private writeRich(chunk: string): void {
    this.withComposerHidden(() => {
      process.stdout.write(chunk);
    });
  }
}

function clearRenderedBlock(lineCount: number): string {
  if (lineCount <= 0) return "";
  const chunks = [`\u001b[${lineCount}A`];
  for (let index = 0; index < lineCount; index += 1) {
    chunks.push("\u001b[2K\r");
    if (index < lineCount - 1) chunks.push("\n");
  }
  if (lineCount > 1) chunks.push(`\u001b[${lineCount - 1}A`);
  return chunks.join("");
}

function previewInput(name: string, input: unknown): string {
  if (input === undefined || input === null) {
    return "";
  }
  try {
    const text = safeTerminalText(JSON.stringify(input));
    if (text.length <= 60) {
      return ` ${text}`;
    }
    return ` ${text.slice(0, 57)}...`;
  } catch {
    return "";
  }
}

function summarizeOutput(output: string): string {
  const safeOutput = safeTerminalText(output);
  if (safeOutput.length <= 80) {
    return safeOutput;
  }
  return `${safeOutput.slice(0, 77)}...`;
}
