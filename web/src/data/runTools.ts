// The tool each run is calling now, from the feed's agent_item events (agentd's run rows do not carry it).
import i18next from '../i18n';

/** The tool calls still open per run: run id → [item id, tool name] pairs, in the order they started. */
export type RunTools = Readonly<Record<string, ReadonlyArray<readonly [string, string]>>>;

/** `tools` after one agent_item event's `data`: a tool call that started opens on its run, a completed one closes, as does the
 *  tool_result that ends a bridge tool's call (`parent_item_id`). */
export function toolsAfter(tools: RunTools, data: string): RunTools {
  let d: { run_id?: string; item_id?: string; parent_item_id?: string; kind?: string; name?: string | null; status?: string };
  try {
    d = JSON.parse(data) as typeof d;
  } catch {
    return tools;
  }
  if ((d.kind !== 'tool_call' && d.kind !== 'tool_result') || !d.run_id) return tools;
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

export const toolOf = (tools: RunTools, runId: string): string | undefined => tools[runId]?.at(-1)?.[1];

type ToolWord = 'exec' | 'read' | 'list' | 'write' | 'edit' | 'move' | 'search' | 'fetch' | 'helper';
const WORD: Readonly<Record<string, ToolWord>> = { exec_command: 'exec', shell: 'exec', bash: 'exec', Bash: 'exec', commandExecution: 'exec', read_file: 'read', Read: 'read', imageView: 'read',
  list_dir: 'list', write_file: 'write', Write: 'write', Edit: 'edit', apply_patch: 'edit', fileChange: 'edit', move_files: 'move', web_search: 'search', WebSearch: 'search', webSearch: 'search',
  fetch: 'fetch', WebFetch: 'fetch', Agent: 'helper', Task: 'helper', spawnAgent: 'helper', sendInput: 'helper', resumeAgent: 'helper', wait: 'helper', closeAgent: 'helper', subAgentActivity: 'helper' };
/** A tool in plain words, else by its own name. */
export const toolName = (name: string): string => (WORD[name] ? i18next.t(`trace:steps.toolName.${WORD[name]}`) : name);
