// The tool each run is calling now, from the feed's agent_item events (agentd's run rows do not carry it).

/** The tool calls still open per run: run id → item id → tool name, in the order they started. */
export type RunTools = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** `tools` after one agent_item event's `data`: a tool call that started opens on its run, a completed one closes. */
export function toolsAfter(tools: RunTools, data: string): RunTools {
  let d: { run_id?: string; item_id?: string; kind?: string; name?: string | null; status?: string } | null;
  try {
    d = JSON.parse(data) as typeof d;
  } catch {
    return tools;
  }
  if (!d || d.kind !== 'tool_call' || !d.run_id || !d.item_id) return tools;
  // agentd sends an item as started, then delta, then completed; one run may have several calls open at once.
  const open = tools[d.run_id] ?? {};
  if (d.status !== 'completed') return d.name && !(d.item_id in open) ? { ...tools, [d.run_id]: { ...open, [d.item_id]: d.name } } : tools;
  if (!(d.item_id in open)) return tools;
  const { [d.item_id]: _, ...rest } = open;
  const { [d.run_id]: __, ...others } = tools;
  return Object.keys(rest).length > 0 ? { ...others, [d.run_id]: rest } : others;
}

/** The tool a run is calling now: the last of its open calls to start. */
export const toolOf = (tools: RunTools, runId: string): string | undefined => Object.values(tools[runId] ?? {}).at(-1);
