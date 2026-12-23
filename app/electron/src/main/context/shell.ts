// The screen context capturer as index.ts starts it: its ports over agentd's client, the blacklist file and config.json.
import { randomUUID } from 'node:crypto';
import { i18n } from '../../common/i18n.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { postSay } from '../../common/desktop-say.ts';
import type { Subsystem } from '../../common/plugins.ts';
import { rejectedHint } from '../../common/push-to-talk.ts';
import { afterSeconds } from '../../common/sleep.ts';
import { contextPolicy, type LookResult } from '../../common/screen-context.ts';
import type { BlacklistFile } from '../attention/blacklist.ts';
import { NO_ANSWER, type UserAnswer } from '../attention/sampler.ts';
import { ContextCapturer, type ContextPorts } from './capturer.ts';

interface ShellContextOptions extends Pick<ContextPorts, 'helper' | 'axWatch' | 'refreshAttention' | 'ownPids' | 'log' | 'onLook'> {
  /** The shell's arguments: `--no-attention` (test and host runs) starts no capturer, so no window is read. */
  argv: readonly string[];
  blacklist: BlacklistFile;
  agentd: Pick<AgentdApi, 'json' | 'text'>;
  /** Manual reading and screen awareness share context. Only awareness supplies attention. */
  plan(): ReadonlySet<Subsystem>;
  settings(): Record<string, unknown>;
  /** The attention sampler, whose `user` the automatic reads follow, paused until `reading` says agentd confirmed its intake
   *  is on; null without one. */
  attention(): { readonly user: UserAnswer; readonly reading: boolean } | null;
  /** Tests drive the timers; Unix milliseconds. */
  clock?: Pick<ContextPorts, 'now' | 'after'>;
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
  return new ContextCapturer({
    ...o,
    post: agentdPost(o.agentd),
    say: (body) => postSay(o.agentd.text.bind(o.agentd), body),
    blacklist: () => o.blacklist.rules(),
    policy: () => contextPolicy(o.settings()),
    user: () => {
      const a = o.attention();
      return a === null ? NO_ANSWER : a.reading ? a.user : { ...a.user, paused: true };
    },
    newId: () => randomUUID().toUpperCase(),
    now: Date.now,
    after: (ms, fn) => afterSeconds(ms / 1000, fn),
    ...o.clock,
    aware: () => o.plan().has('attention'),
    reading: () => o.plan().has('reading'),
  });
}
