const ITEM_TYPES: Record<string, string> = {
  agentMessage: "agent_message",
  commandExecution: "command_execution",
  fileChange: "file_change",
  mcpToolCall: "mcp_tool_call",
  webSearch: "web_search",
};

export class SummaryAccumulator {
  private readonly items = new Map<string, Map<number, string>>();

  append(params: any): { itemId: string; summaryIndex: number; delta: string } | undefined {
    if (
      typeof params.itemId !== "string" ||
      typeof params.summaryIndex !== "number" ||
      typeof params.delta !== "string"
    )
      return undefined;
    const summaries = this.items.get(params.itemId) || new Map<number, string>();
    summaries.set(
      params.summaryIndex,
      `${summaries.get(params.summaryIndex) || ""}${params.delta}`,
    );
    this.items.set(params.itemId, summaries);
    return { itemId: params.itemId, summaryIndex: params.summaryIndex, delta: params.delta };
  }

  complete(item: any): any {
    if (typeof item.id !== "string") return item;
    const summaries = this.items.get(item.id);
    this.items.delete(item.id);
    if (!summaries || (Array.isArray(item.summary) && item.summary.length)) return item;
    return {
      ...item,
      summary: [...summaries.entries()]
        .sort(([first], [second]) => first - second)
        .map(([, text]) => text),
    };
  }

  clear(): void {
    this.items.clear();
  }
}

// App-server thread item -> the exec-style row codexTranslator understands; undefined when the item has no visible row.
export function adaptItem(item: any, done: boolean): any {
  if (item.type === "reasoning")
    return done
      ? {
          type: "item.completed",
          item: {
            ...item,
            text: Array.isArray(item.summary) ? item.summary.join("\n") : "",
          },
        }
      : undefined;
  if (!ITEM_TYPES[item.type]) return undefined;
  return {
    type: done ? "item.completed" : "item.started",
    item: {
      ...item,
      type: ITEM_TYPES[item.type],
      aggregated_output: item.aggregatedOutput,
      exit_code: item.exitCode,
      ...(item.changes
        ? {
            changes: item.changes.map((change: any) => ({
              ...change,
              kind: change.kind?.type || change.kind,
            })),
          }
        : {}),
    },
  };
}
