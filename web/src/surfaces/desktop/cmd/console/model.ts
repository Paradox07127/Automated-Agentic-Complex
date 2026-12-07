// What the menu bar popover reads: agentd's `/desktop/presence` (her line, the first thing waiting) and the shell's runtime
// snapshot (the component status row).
import { useEffect, useState } from 'react';
import { getBridge, type ProcessState, type RecentAnnouncement } from '../../../../bridge';
import type { RuntimeChildState, RuntimeSnapshot } from '../../../../bridge/runtimeSnapshot';
import { voiceText } from '../../../../domain/voiceState';
import i18next from '../../../../i18n';
import type { NavTarget } from '../../../../shell/nav';
import { pendingCount } from '../actions';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** What waits on the user, as the popover's row says it: the first one's kind and title, and how many in all. */
export interface Waiting {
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

export function waitingOf(presence: unknown): Waiting | null {
  const pending = obj(obj(presence)?.pending);
  const total = pendingCount(presence);
  if (!pending || total === 0) return null;
  for (const [key, kind] of KINDS) {
    const rows = pending[key];
    const first = Array.isArray(rows) ? str(obj(rows[0])?.title) : null;
    if (first) return { kind: i18next.t(kind), title: first, total };
  }
  return { kind: i18next.t('common:status.pending'), title: i18next.t('surfaces:console.waiting.total', { count: total }), total };
}

/** Her line on the card: agentd's `role.doing`; null without one. */
export function doingOf(presence: unknown): string | null {
  return str(obj(obj(presence)?.role)?.doing);
}

/** The shell's runtime snapshot, kept current; null until read. */
export function useRuntime(): RuntimeSnapshot | null {
  const [runtime, setRuntime] = useState<RuntimeSnapshot | null>(null);
  useEffect(() => {
    const bridge = getBridge();
    let live = true;
    bridge.app.runtime().then(
      (r) => live && setRuntime((prev) => prev ?? r),
      () => {},
    );
    const off = bridge.app.onRuntime(setRuntime);
    return () => {
      live = false;
      off();
    };
  }, []);
  return runtime;
}

/** 最近消息's rows as native keeps them; empty until pushed. */
export function useRecent(): RecentAnnouncement[] {
  const [rows, setRows] = useState<RecentAnnouncement[]>([]);
  useEffect(() => getBridge().desktop.onRecent(setRows), []);
  return rows;
}

/** StatusLamp's state for a cell; a failed cell draws as the panels' unplugged mark instead. */
type Tone = 'ok' | 'paused' | 'failed' | 'idle';

/** A cell's tone and the key of its word. */
type CellState = readonly [Tone, ProcessKey];
type ProcessKey =
  | 'common:status.notResponding' | 'common:status.notRunning' | 'common:status.failed'
  | `surfaces:console.process.${'running' | 'external' | 'starting' | 'backoff' | 'portInUse' | 'reconnecting'}`;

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

/** The helper's states that are trouble; the others leave it off the row. */
const HELPER: Readonly<Record<string, CellState>> = { failed: ['failed', 'common:status.failed'], port_in_use: ['failed', 'surfaces:console.process.portInUse'] };

export interface StatusCell {
  name: string;
  tone: Tone;
  label: string;
  /** Where a click on it goes: the component's 诊断 row, or 语音's settings. */
  to: NavTarget;
}

/** 后台, 角色 and 语音, as the home page's row; 助手 only while the platform helper is in trouble. `agentdDown` stands the
 *  service in as unanswering. */
export function statusCells(rt: RuntimeSnapshot | null, helper: ProcessState | null | undefined, agentdDown: boolean): StatusCell[] {
  if (!rt) return [];
  const t = i18next.t;
  const cell = (name: string, [tone, label]: CellState, to: NavTarget): StatusCell => ({ name, tone, label: t(label), to });
  const helperState = helper && (HELPER[helper.state] ?? (helper.state.startsWith('backoff') ? (['paused', 'surfaces:console.process.reconnecting'] as const) : null));
  return [
    cell(t('surfaces:console.cell.agentd'), agentdDown ? PROCESS.failed : PROCESS[rt.processes.agentd.state], { page: 'diag', item: 'agentd' }),
    cell(t('common:nav.operator'), PROCESS[rt.processes.avatar.state], { page: 'diag', item: 'avatar' }),
    { name: t('plugins:voice'), tone: TTS_TONE[rt.tts.state], label: voiceText(rt.tts.state, rt.tts.retry_after_s, rt.tts.reason), to: { page: 'settings', group: 'speak', item: 'tts' } },
    ...(helperState ? [cell(t('surfaces:console.cell.helper'), helperState, { page: 'diag' })] : []),
  ];
}
