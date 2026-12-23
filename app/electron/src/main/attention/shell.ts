// The attention sampler as index.ts starts it: its ports over agentd's client, the blacklist file and config.json.
import type { AgentdApi } from '../../common/c6.ts';
import type { Subsystem } from '../../common/plugins.ts';
import { afterSeconds, every } from '../../common/sleep.ts';
import { agentdPost } from '../context/shell.ts';
import type { BlacklistFile } from './blacklist.ts';
import { type AttentionPorts, AttentionSampler } from './sampler.ts';

interface ShellAttentionOptions extends Omit<AttentionPorts, 'post' | 'postCoarse' | 'aware' | 'blacklist' | 'sensing' | 'now' | 'every' | 'after'> {
  /** The shell's arguments: `--no-attention` (test and host runs) starts no sampler, so no window title is read. */
  argv: readonly string[];
  agentd: Pick<AgentdApi, 'json'>;
  blacklist: BlacklistFile;
  settings(): Record<string, unknown>;
  /** shellPlan of the plug-ins agentd runs with: without `attention` the samples feed only this shell (give-way, surfaces)
   *  and agentd's `/user/coarse`. */
  plan(): ReadonlySet<Subsystem>;
}

/** The sampler, idle until the helper says hello and agentd runs; null with `--no-attention`. */
export function shellAttention(o: ShellAttentionOptions): AttentionSampler | null {
  if (o.argv.includes('--no-attention')) return null;
  const post = agentdPost(o.agentd);
  return new AttentionSampler({
    ...o,
    post: async (body) => (await post('/context/attention', body)).status,
    postCoarse: (body) => post('/user/coarse', body),
    aware: () => o.plan().has('attention'),
    blacklist: () => o.blacklist.rules(),
    // Anything but a saved `false` is on.
    sensing: () => {
      const s = o.settings();
      return { input: s.sense_input_counts !== false, redact: s.redact_sensitive !== false };
    },
    now: Date.now,
    every,
    after: (ms, fn) => afterSeconds(ms / 1000, fn),
  });
}
