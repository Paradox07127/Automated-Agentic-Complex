// The tool each run is calling now, from the feed's agent_item events (agentd's run rows do not carry it).

/** The tool calls still open per run: run id → [item id, tool name] pairs, in the order they started. */
export type RunTools = Readonly<Record<string, ReadonlyArray<readonly [string, string]>>>;

/** `tools` after one agent_item event's `data`: a tool call that started opens on its run, a completed one closes, as does the
 *  tool_result that ends a bridge tool's call (`parent_item_id`). */
export function toolsAfter(tools: RunTools, data: string): RunTools {
  let d: { run_id?: string; item_id?: string; parent_item_id?: string; kind?: string; name?: string | null; status?: string } | null;
  try {
    d = JSON.parse(data) as typeof d;
  } catch {
    return tools;
  }
  if (!d || (d.kind !== 'tool_call' && d.kind !== 'tool_result') || !d.run_id) return tools;
  const id = d.kind === 'tool_result' ? d.parent_item_id : d.item_id;
  if (!id) return tools;
  // agentd sends an item as started, then delta, then completed; one run may have several calls open at once.
  const open = tools[d.run_id] ?? [];
  const known = open.some(([i]) => i === id);
  if (d.status !== 'completed') return d.kind === 'tool_call' && d.name && !known ? { ...tools, [d.run_id]: [...open, [id, d.name]] } : tools;
  if (!known) return tools;
  const rest = open.filter(([i]) => i !== id);
  const { [d.run_id]: _, ...others } = tools;
  return rest.length > 0 ? { ...others, [d.run_id]: rest } : others;
}

/** The tool a run is calling now: the last of its open calls to start. */
export const toolOf = (tools: RunTools, runId: string): string | undefined => tools[runId]?.at(-1)?.[1];
