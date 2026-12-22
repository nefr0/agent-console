import { codexTranslator } from "./codex.ts";
import { adaptItem, SummaryAccumulator } from "./codex-app-items.ts";
import type { AgentCtx } from "./types.ts";

interface ChildAgent {
  path: string;
  call: string;
  text: string;
  translate: (row: any) => void;
  emit: (event: any) => void;
  done?: boolean;
  failed?: string;
  prompt?: string;
  promptSent?: boolean;
  summaries: SummaryAccumulator;
}

const PARENT_ACTIVITY_TYPES = ["agentMessage", "reasoning", "commandExecution", "mcpToolCall"];

// A subagent that dies (usage exhausted, crash) never sends subAgentActivity "completed"; without this it counts as background work forever.
function childFailure(method: string, params: any): string {
  if (method === "turn/completed" && ["failed", "interrupted"].includes(params.turn?.status))
    return params.turn?.error?.message || `turn ${params.turn.status}`;
  if (method === "error" && !params.willRetry) return params.error?.message || "Codex error.";
  return "";
}

// Subagents by thread id. Codex does not start a parent turn when one finishes after the parent's turn ended, so we do.
export class SubagentTracker {
  readonly children = new Map<string, ChildAgent>();
  private readonly pendingPrompts = new Map<string, { callId: string; prompt: string }>();
  heartbeat = 0; // child progress never reaches ctx.event otherwise; the stale-background sweep needs proof of life
  unseen: string[] = []; // finished while the parent turn ran, before the parent model looked again
  private readonly ctx: AgentCtx;

  constructor(ctx: AgentCtx) {
    this.ctx = ctx;
  }

  backgroundChanged(): void {
    this.ctx.event({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [...this.children]
        .filter(([, child]) => !child.done)
        .map(([threadId, child]) => ({
          task_id: threadId,
          tool_use_id: child.call,
          description: child.path,
        })),
    });
  }

  doneText(threadId: string): string {
    const child = this.children.get(threadId)!;
    if (child.failed) return `[Background subagent ${child.path} failed: ${child.failed}]`;
    return `[Background subagent ${child.path} finished. Its final message:]\n${child.text.trim() || "(no message)"}`;
  }

  // A notification for another thread than the parent session.
  onChildNotification(method: string, params: any, busy: boolean): void {
    const child = this.children.get(params.threadId);
    if (!child) return;
    if (!child.done && Date.now() - this.heartbeat > 60_000) {
      this.heartbeat = Date.now();
      this.ctx.event({ type: "system", subtype: "task_updated", task_id: params.threadId });
    }
    if (
      method === "item/completed" &&
      params.item?.type === "agentMessage" &&
      typeof params.item.text === "string"
    )
      child.text = params.item.text;
    if (!child.done && method === "item/reasoning/summaryTextDelta")
      forwardChildSummary(child, params);
    // Child output reaches the parent card through the child's own translator, tagged with the spawning call. Turn lifecycle is never fed to it.
    if (!child.done && (method === "item/started" || method === "item/completed"))
      forwardChildItem(child, params.item || {}, method === "item/completed");
    const failure = childFailure(method, params);
    if (!child.done && failure) {
      child.done = true;
      child.failed = failure.slice(0, 300);
      child.summaries.clear();
      this.ctx.event({
        type: "system",
        subtype: "task_notification",
        task_id: params.threadId,
        tool_use_id: child.call,
        status: "failed",
        summary: child.failed,
      });
      this.settled(params.threadId, busy);
    }
  }

  // The parent model ran after the result arrived.
  noteParentActivity(itemType: string): void {
    if (
      itemType !== "subAgentActivity" &&
      this.unseen.length &&
      PARENT_ACTIVITY_TYPES.includes(itemType)
    )
      this.unseen = [];
  }

  // A subAgentActivity item in the parent thread.
  onActivity(item: any, done: boolean, busy: boolean): void {
    if (!done || !item.agentThreadId) return;
    const child = this.children.get(item.agentThreadId);
    if (item.kind === "started" && !child) this.started(item);
    if (child && item.prompt) this.setPrompt(child, item.prompt);
    if (item.kind === "completed" && child && !child.done)
      this.completed(item.agentThreadId, child, busy);
  }

  rememberPrompt(callId: string, prompt: string, threadId: string, exactCall = true): void {
    const child = this.children.get(threadId);
    if (child && (!exactCall || child.call === callId)) {
      this.setPrompt(child, prompt);
      return;
    }
    this.pendingPrompts.set(threadId, { callId, prompt });
  }

  wakeUnseen(): void {
    for (const threadId of this.unseen.splice(0))
      this.ctx.event({ type: "subagent_wake", text: this.doneText(threadId) });
  }

  private started(item: any): void {
    const ctx = this.ctx;
    const pending = this.pendingPrompts.get(item.agentThreadId);
    const prompt = typeof item.prompt === "string" ? item.prompt : pending?.prompt;
    this.pendingPrompts.delete(item.agentThreadId);
    this.children.set(item.agentThreadId, {
      path: item.agentPath || "subagent",
      call: item.id,
      text: "",
      prompt,
      promptSent: typeof prompt === "string",
      summaries: new SummaryAccumulator(),
      translate: codexTranslator((event) => ctx.event({ ...event, parent_tool_use_id: item.id })),
      emit: (event) => ctx.event({ ...event, parent_tool_use_id: item.id }),
    });
    ctx.event({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: item.id,
            name: "Agent",
            input: {
              description: item.agentPath || "Subagent",
              ...(prompt ? { prompt } : {}),
            },
          },
        ],
      },
    });
    ctx.event({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: item.id,
            content: "Started in the background.",
          },
        ],
      },
    });
    ctx.event({
      type: "system",
      subtype: "task_started",
      task_id: item.agentThreadId,
      tool_use_id: item.id,
      task_type: "local_agent",
      is_backgrounded: true,
      description: item.agentPath,
    });
    this.backgroundChanged();
  }

  private setPrompt(child: ChildAgent, prompt: string): void {
    if (!prompt || child.promptSent) return;
    child.prompt = prompt;
    child.promptSent = true;
    this.ctx.event({
      type: "tool_update",
      tool_use_id: child.call,
      name: "Agent",
      input: { description: child.path, prompt },
    });
  }

  private completed(threadId: string, child: ChildAgent, busy: boolean): void {
    child.done = true;
    child.summaries.clear();
    this.ctx.event({
      type: "system",
      subtype: "task_notification",
      task_id: threadId,
      tool_use_id: child.call,
      status: "completed",
      summary: child.text.slice(0, 300),
    });
    this.settled(threadId, busy);
  }

  private settled(threadId: string, busy: boolean): void {
    this.backgroundChanged();
    if (busy) this.unseen.push(threadId);
    else this.ctx.event({ type: "subagent_wake", text: this.doneText(threadId) });
  }
}

function forwardChildItem(child: ChildAgent, item: any, done: boolean): void {
  const row = adaptItem(done ? child.summaries.complete(item) : item, done);
  if (row)
    child.translate(
      row.item?.questions ? { ...row, item: { ...row.item, questions: undefined } } : row,
    ); // a child cannot raise a console question card
}

function forwardChildSummary(child: ChildAgent, params: any): void {
  const delta = child.summaries.append(params);
  if (!delta) return;
  child.emit({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: delta.summaryIndex,
      delta: { type: "thinking_delta", thinking: delta.delta },
    },
  });
}
