// What the menu bar popover reads: agentd's `/desktop/presence` (her line, the first thing waiting), its `/desktop/inbox`
// (最近消息) and the shell's runtime snapshot (the component status row).
import { useEffect, useState } from 'react';
import { getBridge, type DesktopState, type ProcessState, type ProcessStateText } from '../../../../bridge';
import { get } from '../../../../bridge/agentd';
import type { DesktopInboxResponse } from '../../../../bridge/agentd-routes.generated';
import type { RuntimeChildState, RuntimeSnapshot } from '../../../../bridge/runtimeSnapshot';
import { voiceText } from '../../../../domain/voiceState';
import i18next from '../../../../i18n';
import type { NavTarget } from '../../../../shell/nav';
import { pendingCount } from '../actions';
import { formatClock } from '../../../../../../protocol/ui-bridge/time.mts';
import { asObject, nonEmptyString } from '../../../../../../protocol/ui-bridge/values.mts';

/** What waits on the user, as the popover's row says it: the first one's kind and title, and how many in all. */
interface Waiting {
  kind: string;
  title: string;
  total: number;
}

/** Approvals first, then her questions, then results to look at (the order the brief's 待处理 decides them in). */
const KINDS = [
  ['approvals', 'common:status.awaitingApproval'],
  ['questions', 'common:status.awaitingAnswer'],
  ['results', 'surfaces:console.waiting.reviews'],
] as const;

export function waitingOf(presence: unknown, live?: DesktopState['live']): Waiting | null {
  const pending = asObject(asObject(presence)?.pending);
  const total = pendingCount(presence, live);
  if (live?.on && live.pending) return { kind: i18next.t('surfaces:live.focus'),
    title: i18next.t(live.phase === 'manual' ? 'surfaces:live.manual' : 'surfaces:live.review'), total };
  if (!pending || total === 0) return null;
  for (const [key, kind] of KINDS) {
    const rows = pending[key];
    const first = Array.isArray(rows) ? nonEmptyString(asObject(rows[0])?.title) : null;
    if (first) return { kind: i18next.t(kind), title: first, total };
  }
  return { kind: i18next.t('common:status.pending'), title: i18next.t('surfaces:console.waiting.total', { count: total }), total };
}

/** A 最近消息 row; `time` is the local `HH:mm` it came at. */
export interface RecentRow {
  id: string;
  text: string;
  time: string;
  unread: boolean;
}

/** 最近消息's rows as agentd keeps them: read once, then each feed `inbox`; empty until read. */
export function useRecent(): RecentRow[] {
  const [rows, setRows] = useState<RecentRow[]>([]);
  useEffect(() => {
    let alive = true;
    const take = (inbox: DesktopInboxResponse) => {
      if (alive) setRows(inbox.recent.map((r) => ({ id: r.id, text: r.text, time: formatClock(r.at * 1000), unread: r.unread })));
    };
    const read = () => void get<DesktopInboxResponse>('/desktop/inbox').then(take, (e) => console.error('inbox read failed', e));
    read();
    const stop = getBridge().feed.subscribe((e) => {
      if (e.event === 'inbox') take(JSON.parse(e.data) as DesktopInboxResponse);
    }, read);
    return () => {
      alive = false;
      stop();
    };
  }, []);
  return rows;
}

/** StatusLamp's state for a cell; a failed cell draws as the panels' unplugged mark instead. */
type Tone = 'ok' | 'paused' | 'failed' | 'idle';

/** A cell's tone and the key of its word. */
type CellState = readonly [Tone, ProcessKey];
type ProcessKey =
  | 'common:status.notResponding' | 'common:status.notRunning' | 'common:status.failed'
  | `surfaces:console.process.${'running' | 'external' | 'starting' | 'backoff' | 'portInUse' | 'reconnecting' | 'helperFailed'}`;

const PROCESS: Record<RuntimeChildState, CellState> = {
  running: ['ok', 'surfaces:console.process.running'],
  external: ['ok', 'surfaces:console.process.external'],
  starting: ['idle', 'surfaces:console.process.starting'],
  backoff: ['paused', 'surfaces:console.process.backoff'],
  port_in_use: ['failed', 'surfaces:console.process.portInUse'],
  failed: ['failed', 'common:status.notResponding'],
  stopped: ['idle', 'common:status.notRunning'],
};

const TTS_TONE: Record<RuntimeSnapshot['tts']['state'], Tone> = { ready: 'ok', probing: 'idle', unknown: 'idle', cold: 'paused', unreachable: 'failed', off: 'idle' };

/** The helper's states (ProcessStateText) that are trouble; the others leave it off the row. */
function helperCell(state: ProcessStateText): CellState | null {
  if (state.startsWith('failed')) return ['failed', 'surfaces:console.process.helperFailed'];
  if (state === 'portInUse') return ['failed', 'surfaces:console.process.portInUse'];
  return state.startsWith('backoff') ? ['paused', 'surfaces:console.process.reconnecting'] : null;
}

interface StatusCell {
  name: string;
  tone: Tone;
  label: string;
  /** Where a click on it goes: the component's 诊断 row (开发者模式 only), or 语音's settings; none: not a link. */
  to?: NavTarget;
}

/** 后台服务, 角色 and 语音, as the home page's row; 系统联动 only while the platform helper is in trouble. `agentdDown` stands the
 *  service in as unanswering. */
export function statusCells(rt: RuntimeSnapshot | null, helper: ProcessState | null | undefined, agentdDown: boolean, dev: boolean): StatusCell[] {
  if (!rt) return [];
  const t = i18next.t;
  const cell = (name: string, [tone, label]: CellState, to: NavTarget): StatusCell => ({ name, tone, label: t(label), ...(dev ? { to } : {}) });
  const helperState = helper && helperCell(helper.state);
  return [
    cell(t('surfaces:console.cell.agentd'), agentdDown ? PROCESS.failed : PROCESS[rt.processes.agentd.state], { page: 'diag', item: 'agentd' }),
    cell(t('common:nav.operator'), PROCESS[rt.processes.avatar.state], { page: 'diag', item: 'avatar' }),
    { name: t('plugins:voice'), tone: TTS_TONE[rt.tts.state], label: voiceText(rt.tts.state, rt.tts.retry_after_s, rt.tts.reason), to: { page: 'settings', group: 'perm', item: 'tts' } },
    ...(helperState ? [cell(t('surfaces:console.cell.helper'), helperState, { page: 'diag' })] : []),
  ];
}
