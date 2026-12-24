import type { RuntimeChildState, RuntimeSnapshot } from '../../../../bridge/runtimeSnapshot';
import { processState, VOICE_LAMP, type Lamp } from '../../../../domain/processState';
import { voiceText } from '../../../../domain/voiceState';
import i18next from '../../../../i18n';
import type { NavTarget } from '../../../../shell/nav';
import { count, type DesktopPresence } from '../../tags/presence';

/** The approvals and questions that wait, as the popover's one row says them: the first one's kind and title, and how many more. */
interface Waiting {
  kind: string;
  title: string;
  more: number;
}

/** Approvals first, then her questions (the order the brief's 待处理 decides them in). */
const KINDS = [
  ['approvals', 'common:status.awaitingApproval'],
  ['questions', 'common:status.awaitingAnswer'],
] as const;

export function waitingOf(presence: DesktopPresence | null): Waiting | null {
  const more = count(presence, 'approvals') + count(presence, 'questions') - 1;
  for (const [key, kind] of KINDS) {
    const first = presence?.pending?.[key][0];
    if (first) return { kind: i18next.t(kind), title: first.title ?? i18next.t('surfaces:presence.approval'), more };
  }
  return null;
}

/** The helper's states that are trouble; the others leave it off the row. */
const HELPER = {
  failed: ['failed', 'surfaces:console.process.helperFailed'],
  backoff: ['paused', 'surfaces:console.process.reconnecting'],
} as const satisfies Partial<Record<RuntimeChildState, readonly [Lamp, string]>>;

interface StatusCell {
  name: string;
  /** A failed cell draws as the panels' unplugged mark, `label` its tip. */
  tone: Lamp;
  label: string;
  /** Where a click on it goes: the component's 诊断 row (开发者模式 only), or 语音's settings; none: not a link. */
  to?: NavTarget;
}

/** 后台服务, 角色 and 语音, as the home page's row; 系统联动 only while the platform helper is in trouble. */
export function statusCells(rt: RuntimeSnapshot | null, dev: boolean): StatusCell[] {
  if (!rt) return [];
  const t = i18next.t;
  const cell = (name: string, [tone, label]: readonly [Lamp, string], to: NavTarget): StatusCell => ({ name, tone, label, ...(dev ? { to } : {}) });
  const process = (state: RuntimeChildState): [Lamp, string] => (state === 'port_in_use' ? ['failed', t('surfaces:console.process.portInUse')] : processState(state));
  const helper = rt.processes.helper?.state;
  return [
    cell(t('surfaces:console.cell.agentd'), process(rt.processes.agentd.state), { page: 'diag', item: 'agentd' }),
    cell(t('common:nav.operator'), process(rt.processes.avatar.state), { page: 'diag', item: 'avatar' }),
    { name: t('plugins:voice'), tone: VOICE_LAMP[rt.tts.state], label: voiceText(rt.tts.state, rt.tts.reason), to: { page: 'features', item: 'tts' } },
    ...(helper === 'failed' || helper === 'backoff' ? [cell(t('surfaces:console.cell.helper'), [HELPER[helper][0], t(HELPER[helper][1])], { page: 'diag' })] : []),
  ];
}
