// The tool each run is calling now, from the feed's agent_item events (agentd's run rows do not carry it).

/** `tools` after one agent_item event's `data`: a tool call that started names its run's tool, a completed one clears it. */
export function toolsAfter(tools: Readonly<Record<string, string>>, data: string): Record<string, string> {
  let d: { run_id?: string; kind?: string; name?: string | null; status?: string } | null;
  try {
    d = JSON.parse(data) as typeof d;
  } catch {
    return tools;
  }
  if (!d || d.kind !== 'tool_call' || !d.run_id) return tools;
  // agentd sends an item as started, then delta, then completed.
  const { [d.run_id]: _, ...rest } = tools;
  return d.status !== 'completed' && d.name ? { ...rest, [d.run_id]: d.name } : rest;
}
