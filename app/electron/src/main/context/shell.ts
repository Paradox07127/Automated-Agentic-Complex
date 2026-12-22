// The screen context capturer as index.ts starts it: its ports over agentd's client, the blacklist file and config.json.
import { randomUUID } from 'node:crypto';
import { i18n } from '../../common/i18n.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { postSay } from '../../common/desktop-say.ts';
import type { Subsystem } from '../../common/plugins.ts';
import { rejectedHint } from '../../common/push-to-talk.ts';
import { contextPolicy, type LookResult } from '../../common/screen-context.ts';
import type { AxWatchMux } from '../attention/ax-watch.ts';
import type { BlacklistFile } from '../attention/blacklist.ts';
import { NO_ANSWER, type UserAnswer } from '../attention/sampler.ts';
import { ContextCapturer, type ContextPorts } from './capturer.ts';

export interface ShellContextOptions {
  /** The shell's arguments: `--no-attention` (test and host runs) starts no capturer, so no window is read. */
  argv: readonly string[];
  helper: ContextPorts['helper'];
  /** Shared `ax.watch` mux. */
  axWatch: AxWatchMux;
  /** Shared blacklist file. */
  blacklist: BlacklistFile;
  agentd: Pick<AgentdApi, 'json' | 'text'>;
  /** Manual reading and screen awareness share context. Only awareness supplies attention. */
  plan(): ReadonlySet<Subsystem>;
  /** config.json as saved now; `{}` when it cannot be read. */
  settings(): Record<string, unknown>;
  /** The attention sampler, whose `user` the automatic reads follow, paused until `reading` says agentd confirmed its intake
   *  is on; null without one. */
  attention(): { readonly user: UserAnswer; readonly reading: boolean } | null;
  /** Asks the attention sampler for a beat now; the capturer reads on beats and AX notifications. */
  refreshAttention(): void;
  ownPids(): readonly number[];
  log(line: string): void;
  /** Tests drive the timers; Unix milliseconds. */
  clock?: Pick<ContextPorts, 'now' | 'after'>;
  onLook?: ContextPorts['onLook'];
}

/** A POST to agentd; status 0 when agentd could not be reached, a null body when it is not a JSON object. */
export function agentdPost(agentd: Pick<AgentdApi, 'json'>): ContextPorts['post'] {
  return async (path, body) => {
    try {
      return await agentd.json('POST', path, body);
    } catch {
      return { status: 0, body: null };
    }
  };
}

/** A look she was asked puts 正在识读 on the desktop stack; another says on the desktop why not. Nothing without the panels. */
export function lookReceipt(desktop: () => { source: { addLookReceipt(title: string): void }; notice(text: string): void } | null):
  (result: LookResult) => void {
  return (result) => {
    if (result.kind === 'asked') return desktop()?.source.addLookReceipt(result.title);
    const reason = result.kind === 'refused' ? i18n.t(`appCommon:look.why.${result.why}`)
      : result.kind === 'failed' ? i18n.t('appCommon:look.offline') : rejectedHint(result.error, result.runtime);
    desktop()?.notice(i18n.t('appCommon:look.fail', { reason }));
  };
}

/** Idle until agentd runs; null with `--no-attention`. */
export function shellContext(o: ShellContextOptions): ContextCapturer | null {
  if (o.argv.includes('--no-attention')) return null;
  const clock = o.clock ?? {
    now: Date.now,
    after: (ms: number, fn: () => void) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  };
  return new ContextCapturer({
    helper: o.helper, axWatch: o.axWatch, post: agentdPost(o.agentd), say: (body) => postSay(o.agentd.text.bind(o.agentd), body), blacklist: () => o.blacklist.rules(),
    // No saved settings is the default policy, `contextPolicy({})`.
    policy: () => contextPolicy(o.settings()),
    user: () => {
      const a = o.attention();
      return a === null ? NO_ANSWER : a.reading ? a.user : { ...a.user, paused: true };
    },
    refreshAttention: o.refreshAttention,
    ownPids: o.ownPids, newId: () => randomUUID().toUpperCase(), now: clock.now, after: clock.after, log: o.log,
    aware: () => o.plan().has('attention'), reading: () => o.plan().has('reading'), ...(o.onLook && { onLook: o.onLook }),
  });
}
