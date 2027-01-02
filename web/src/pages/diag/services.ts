// What each 总览 row says of its service, from what the page has read; a feature nothing reports on reads 已开启, never 正常.
import type { CapabilitiesResponse, DiagStateResponse, LiveStateResponse, MocapHealthResponse, MotionSettingsResponse, PluginsTableResponse } from '../../bridge/agentd-routes.generated';
import type { AppInfo, PermissionState, SupervisorTarget } from '../../bridge/protocol';
import type { RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { SERVICE_IDS, type LogSourceId, type PermissionKind, type ServiceId } from '../../../../protocol/ui-bridge/shell.mts';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { formatDuration, isoToMs, type Health, type VisualStateKey } from '../../domain';
import { codeText, explain, type Failure } from '../../domain/errorText';
import { ttsText, voiceLamp, voiceShort, voiceSource, voiceText } from '../../domain/voiceState';
import i18next from '../../i18n';
import type { NavTarget } from '../../shell/nav';
import { type PluginState } from '../../shell/plugins';
import { prerequisiteReason, switchRoute, unmetRequires } from '../../shell/switches';
import { LIVE_WHY } from '../settings/groups/LiveScreen';
import { mocapOwn } from '../settings/groups/ServiceSecrets';
import { testFailure } from '../settings/testFailure';
import { PLUGIN_ROW, ROW_IDS, SERVICE_ROW, type RowId } from './coverage';
import { capReason, KERNEL_CAPS, lampOf, processesOf, type DiagIssue, type DiagProcess } from './status';

/** A read of one feature's own route: `data` as last read, `error` of a read that failed. */
interface Read<T> {
  data: T | undefined;
  error: unknown;
}

interface Reads {
  dev: boolean;
  now: number;
  /** agentd is gone: the time of the last data (0 when nothing was read). */
  staleAt: number | null;
  runtime: RuntimeSnapshot;
  /** useOffDesktop's: a restart cannot bring her. */
  away: 'hidden' | 'noModel' | 'none' | null;
  health: Health;
  /** The engine's own read is on its way. */
  engineReading: boolean;
  model: string | null;
  d: DiagStateResponse | null;
  issues: DiagIssue[];
  /** /capabilities could not be read: `issues` says nothing about the kernel. */
  capsUnread: boolean;
  caps: CapabilitiesResponse | null;
  perms: Partial<Record<PermissionKind, PermissionState>>;
  plugins: PluginState;
  table: PluginsTableResponse['builtin'] | undefined;
  motion: Read<MotionSettingsResponse>;
  mocap: Read<MocapHealthResponse>;
  live: Read<LiveStateResponse>;
  frames: { fps: number | null; p95: number | null; /** Percent. */ scale: number | null; /** Seconds of the last minute over the frame budget. */ over: number; why: string };
  app: AppInfo | null;
}

interface Reading {
  state: VisualStateKey;
  word: string;
  /** The cause or what is known of it, in full. */
  why?: string | null;
  /** The shell's own cause of a restart or failure. */
  cause?: Failure | undefined;
  sub?: string | null;
  /** Where it is set up or put right. */
  to?: NavTarget;
  /** The process a restart of it restarts. */
  restart?: SupervisorTarget;
  /** She is hidden: a restart does nothing, 显示角色 starts her. */
  hidden?: true;
}

export interface ServiceRow extends Reading {
  id: RowId;
}

const t = i18next.t;
const ok = (word: string, why?: string | null): Reading => ({ state: 'ok', word, why: why ?? null });
const failed = (word: string, why: string): Reading => ({ state: 'failed', word, why });
const needs = (why: string, to?: NavTarget): Reading => ({ state: 'warning', word: t('diag:overview.word.needs'), why, ...(to && { to }) });
const on = (why?: string | null): Reading => ({ state: 'idle', word: t('diag:overview.word.on'), why: why ?? null });
const unknown = (why: string): Reading => ({ state: 'idle', word: t('common:status.unknown'), why });
const checking = (): Reading => ({ state: 'waiting', word: t('domain:voice.state.probing') });
const KERNEL: NavTarget = { page: 'settings', group: 'kernel', item: 'kernel' };

const joined = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' │ ') || null;

/** A process the shell runs, as the shell reports it. */
const fromProcess = (p: DiagProcess, why?: string | null): Reading => ({
  state: lampOf(p),
  word: p.state_text,
  why: joined(p.reason, p.backoff_s != null ? t('diag:overview.restartIn', { count: p.backoff_s }) : why),
  cause: p.cause,
});

const CLOCK = (iso: string) => formatClock(isoToMs(iso));

/** A service at an address or run here; null where the shell says nothing of it (应用内置, not in use, off). */
function service(r: Reads, id: ServiceId): Reading | null {
  const { mode, reachable } = r.runtime.services[id];
  if (mode === 'url') return reachable === null ? checking() : reachable ? ok(t('common:status.connected')) : failed(t('common:status.cantConnect'), t('diag:overview.service.down'));
  const p = processesOf(r.runtime, null, null).find((x) => x.key === id);
  return p ? fromProcess(p) : null;
}

const denied = (r: Reads, id: PluginId) =>
  PLUGINS.find((p) => p.id === id)!.permissions.filter((k) => r.perms[k] === 'denied' || r.perms[k] === 'notDetermined');

function permission(kinds: readonly PermissionKind[]): Reading {
  const perms = kinds.map((k) => t(`settings:perms.${k}.label`)).join(t('settings:listSep'));
  return needs(t('diag:overview.service.noPerm', { perms }), { page: 'settings', group: 'privacy', item: kinds[0]! });
}

const liveWhy = (code: string) => t(`settingsGroups:liveScreen.${LIVE_WHY[code] ?? 'failed'}`);
/** Ends of a session that are no fault. */
const LIVE_ENDS: ReadonlySet<string> = new Set(['stopped', 'idle', 'expired']);

type Feature = Exclude<PluginId, 'light_ai' | 'voice'>;

/** What each feature reports of itself once nothing it needs is missing; null: nothing does. */
const REPORT: Readonly<Record<Feature, ((r: Reads, d: DiagStateResponse) => Reading | null) | null>> = {
  personal_agent: null,
  computer_use: null,
  daily_brief: null,
  external_access: null,
  dance: null,
  card_game: null,
  water_play: null,
  garment_pull: null,
  game_dailies: null,
  watch_together: null,
  screen_reading: (_, { observation: { recent } }) => {
    const last = recent.find((x) => x.state === 'ready' || x.state === 'failed');
    if (!last) return null;
    return last.state === 'ready' ? ok(t('common:status.ready'), t('diag:overview.service.readAt', { time: CLOCK(last.at) })) : needs(t('diag:overview.service.readFailed', { time: CLOCK(last.at) }));
  },
  screen_awareness: (_, { observation, context }) =>
    observation.quiet ? { state: 'paused', word: t('common:status.paused'), why: t('diag:overview.service.quiet') } : context.window ? ok(t('common:status.running')) : null,
  screen_live: ({ live: { data, error } }) => {
    if (!data) return error ? unknown(explain(error).text) : null;
    if (data.on) return data.capture_error ? failed(t('common:status.error'), liveWhy(data.capture_error)) : ok(t('common:status.inProgress'));
    return data.ended && !LIVE_ENDS.has(data.ended) ? failed(t('common:status.error'), liveWhy(data.ended)) : { state: 'idle', word: t('common:status.idle') };
  },
  coding_sessions: (_, { hooks: { claude }, sessions: { sessions } }) =>
    claude.installed || sessions.length > 0
      ? ok(t('common:status.connected'), claude.last_at && t('diag:overview.service.sessionsAt', { time: CLOCK(claude.last_at) }))
      : claude.installed === false ? on(t('diag:overview.service.noSessions')) : null,
  // `ranges` holds what the service declared, once it has answered.
  motion_generation: (r) => service(r, 'motion') ?? (Object.keys(r.motion.data?.ranges ?? {}).length > 0 ? ok(t('common:status.ready')) : null),
  motion_capture: (r) => {
    const { data, error } = r.mocap;
    if (data) return data.ok ? ok(t(data.busy ? 'common:status.inProgress' : 'common:status.ready')) : failed(t('common:status.unavailable'), testFailure(data.reason, mocapOwn));
    return error ? unknown(explain(error).text) : service(r, 'mocap');
  },
};

function feature(r: Reads, id: Feature): Reading {
  const to = switchRoute(id);
  // The shell sees its services with agentd or without.
  for (const s of SERVICE_IDS) {
    const seen = SERVICE_ROW[s] === PLUGIN_ROW[id] ? service(r, s) : null;
    if (seen && seen.state !== 'ok') return { to, ...seen };
  }
  if (r.staleAt != null || !r.d) return { to, ...unknown(t(r.staleAt != null ? 'diag:shared.agentdGone' : 'diag:overview.agentd.unreadable')) };
  const kinds = denied(r, id);
  if (kinds.length > 0) {
    // Without pictures to send, 屏幕感知 lacks nothing it would use.
    if (id === 'screen_awareness' && r.caps?.items.share_screenshots.reason === 'off' && kinds.every((k) => k === 'screenRecording'))
      return { ...permission(kinds), why: t('diag:overview.screenOffTextOnly') };
    return permission(kinds);
  }
  const unmet = unmetRequires(id, r.plugins);
  if (unmet.length > 0) return needs(prerequisiteReason(unmet), switchRoute(unmet[0]!.split('|')[0] as PluginId));
  const known = r.table?.[id];
  if (known?.state === 'missing_account') {
    const own = id === 'screen_live' || known.account?.source === 'screen_live';
    if (own) return needs(t(known.account?.error === 'secret_store_unavailable' ? 'settingsGroups:liveScreen.storageError' : 'settingsGroups:liveScreen.needKey'), switchRoute('screen_live'));
    return needs(codeText(known.account?.error) ?? t('settings:feature.why.account'), KERNEL);
  }
  if (known?.state === 'missing_service') return needs(t(id === 'motion_capture' ? 'settingsGroups:secrets.mocapFail.no_service' : 'settingsGroups:secrets.motionFail.no_service'), to);
  return { to, ...(REPORT[id]?.(r, r.d) ?? on()) };
}

function agentd(r: Reads): Reading {
  const p = processesOf(r.runtime, null, r.runtime.agentd_connection).find((x) => x.key === 'agentd')!;
  if (r.staleAt != null) {
    const since = r.staleAt ? t('diag:overview.agentd.goneSince', { time: formatClock(r.staleAt) }) : t('diag:overview.agentd.unreadable');
    const told = fromProcess(p, since);
    return { ...told, state: 'failed', word: p.tone === 'running' ? t('common:status.notResponding') : told.word };
  }
  if (!r.d) return fromProcess(p, t('diag:overview.agentd.unreadable'));
  const { up, started_at } = r.health.agentd;
  return fromProcess(p, up && started_at ? t('diag:overview.agentd.upFor', { time: formatDuration(r.now - started_at) }) : t('diag:overview.agentd.linkOk'));
}

function avatar(r: Reads): Reading {
  const p = processesOf(r.runtime, null, null).find((x) => x.key === 'avatar')!;
  const { fps, p95, scale, over, why } = r.frames;
  const seen = !fps ? why : over === 0 ? t('diag:overview.avatar.steady') : r.dev ? t('diag:overview.avatar.overBudget', { count: over }) : null;
  return {
    ...fromProcess(p, p.tone === 'running' ? seen : t(r.away === 'none' ? 'character:page.empty' : r.away === 'noModel' ? 'character:name.noModel' : 'diag:overview.avatar.hidden')),
    sub: r.dev && fps != null ? joined(`${Math.round(fps)} fps`, p95 != null ? `P95 ${p95.toFixed(1)} ms` : null, scale != null ? t('diag:overview.avatar.scale', { scale }) : null) : null,
  };
}

function runtime(r: Reads): Reading {
  const sub = joined(r.health.runtime.name, r.model);
  if (r.staleAt != null) return { ...unknown(t('diag:overview.runtime.gone')), sub, to: KERNEL };
  if (r.engineReading) return { state: 'idle', word: t('common:status.loading'), to: KERNEL };
  const issue = r.issues.find((i) => KERNEL_CAPS.has(i.id));
  const to = issue?.to ?? KERNEL;
  const { ready, error } = r.health.runtime;
  if (!ready) return { ...failed(t('common:status.unavailable'), issue?.detail ?? (error ? capReason(error) : t('diag:overview.runtime.unreadable'))), sub, to };
  if (r.capsUnread) return { ...unknown(t('diag:overview.runtime.unreadable')), sub, to };
  return { ...(issue ? needs(joined(issue.title, issue.detail)!, to) : ok(t('common:status.ready'), t('diag:overview.runtime.ok'))), sub, to };
}

/** The voice, and the services at an address it speaks through. */
function voice(r: Reads): Reading {
  const tts = r.d?.connections.tts;
  const base = {
    to: { page: 'features', item: 'tts' } satisfies NavTarget,
    sub: joined(tts && voiceSource(tts.provider), r.d?.mouth_voice.muted ? t('diag:shared.muted') : null),
  };
  const down = SERVICE_IDS.filter((id) => SERVICE_ROW[id] === 'voice' && r.runtime.services[id].mode === 'url').map((id) => service(r, id)!).find((s) => s.state === 'failed');
  if (down) return { ...base, ...down, why: joined(down.why, t('diag:overview.voice.textOnly')) };
  if (r.staleAt != null || !tts) return { ...base, ...unknown(t(r.staleAt != null ? 'diag:overview.voice.gone' : 'diag:overview.agentd.unreadable')) };
  const v = r.health.voice;
  const [lamp] = voiceLamp(v);
  const said = voiceText(v.state, v.reason);
  if (v.state === 'unreachable') {
    const last = tts.result && tts.result !== 'complete' && tts.result !== 'cancelled' ? ttsText(tts.result) : r.issues.find((i) => i.id === 'voice')?.detail;
    return { ...base, ...failed(t('common:status.cantConnect'), joined(last, t('diag:overview.voice.textOnly'))!) };
  }
  if (lamp === 'broken') {
    const unset = v.state === 'off' && (!v.reason || v.reason === 'not_configured');
    return { ...base, state: unset ? 'warning' : 'failed', word: voiceShort(v.state, v.reason), why: unset ? capReason('no_tts') : joined(said, t('diag:overview.voice.textOnly')) };
  }
  if (lamp !== 'ok') return { ...base, state: lamp, word: voiceShort(v.state, v.reason), why: said };
  const issue = r.issues.find((i) => i.id === 'voice');
  if (issue) return { ...base, ...needs(issue.detail, base.to) };
  const kinds = denied(r, 'voice');
  if (kinds.length > 0) return { ...base, ...permission(kinds) };
  return { ...base, ...ok(voiceShort(v.state, v.reason), tts.at ? t('diag:overview.voice.lastLine', { time: CLOCK(tts.at) }) : null) };
}

/** The rows for what is on, in the table's order, and the plug-ins that are off. */
export function servicesOf(r: Reads): { rows: ServiceRow[]; off: PluginId[] } {
  const off = PLUGINS.map((p) => p.id).filter((id) => !r.plugins[id]);
  const hidden = new Set(off.map((id) => PLUGIN_ROW[id]));
  /** A service with a row of its own: the app runs it here, or it stands on no other row. */
  const own = (id: 'tts_api' | 'tts_openai' | 'tts_breeze' | 'llm') => {
    const { mode } = r.runtime.services[id];
    const seen = mode === 'local' || (id === 'llm' && mode === 'url') ? service(r, id) : null;
    return seen && { ...seen, to: serviceTarget(id) };
  };
  // Without a config.json nothing can start.
  const restart = (target: SupervisorTarget) => (r.runtime.config_error == null ? { restart: target } : {});
  const helper = processesOf(r.runtime, null, null).find((p) => p.key === 'helper');
  const read = {
    agentd: () => ({ ...agentd(r), ...restart('agentd') }),
    avatar: () => ({ ...avatar(r), ...(r.away === 'hidden' ? { hidden: true as const } : r.away === null && restart('avatar')) }),
    shell: () => ({
      ...ok(t('common:status.running')),
      sub: r.dev && r.app ? joined(r.app.build ? t('diag:overview.source.packaged') : t('diag:overview.source.development'), r.app.buildGit.slice(0, 9)) : null,
    }),
    helper: () => (helper ? fromProcess(helper) : null),
    runtime: () => runtime(r),
    llm: () => own('llm'),
    voice: () => voice(r),
    tts_api: () => own('tts_api'),
    tts_openai: () => own('tts_openai'),
    tts_breeze: () => own('tts_breeze'),
    ...(Object.fromEntries((Object.keys(REPORT) as Feature[]).map((id) => [id, () => feature(r, id)])) as Record<Feature, () => Reading>),
  } satisfies Record<RowId, () => Reading | null>;
  const rows = ROW_IDS.flatMap((id) => {
    const seen = hidden.has(id) ? null : read[id]();
    return seen ? [{ id, ...seen }] : [];
  });
  return { rows, off };
}

/** A service's card in 功能, the compatible API's in 设置 › AI 引擎; the voice interfaces' services share the voice card. */
const serviceTarget = (key: ServiceId): NavTarget => (key === 'llm' ? { page: 'settings', group: 'kernel', item: 'svc_llm' } : { page: 'features', item: `svc_${key.startsWith('tts') ? 'tts' : key}` });

/** Where a row's service is set up; null for the app's own parts. */
export function settingsOf(id: RowId): NavTarget | null {
  if (id === 'runtime') return KERNEL;
  if (id === 'voice') return { page: 'features', item: 'tts' };
  const s = SERVICE_IDS.find((k) => k === id);
  if (s) return serviceTarget(s);
  const p = PLUGINS.find((x) => x.id === id);
  return p ? switchRoute(p.id) : null;
}

const LOG_OF: Readonly<Partial<Record<RowId, LogSourceId>>> = { avatar: 'avatar', shell: 'companion', helper: 'helper', llm: 'services', tts_api: 'services', tts_openai: 'services', tts_breeze: 'services' };

/** The log a row's service writes: its own process's, else the background service's. */
export function logOf(id: RowId, rt: RuntimeSnapshot | null, d: DiagStateResponse | null): LogSourceId {
  if (id === 'voice') {
    const provider = d?.connections.tts.provider;
    return provider === 'local-gsv' ? 'voice' : provider === 'local-breeze' ? 'voiceBreeze' : 'agentd';
  }
  if ((id === 'motion_generation' && rt?.services.motion.mode === 'local') || (id === 'motion_capture' && rt?.services.mocap.mode === 'local')) return 'services';
  return LOG_OF[id] ?? 'agentd';
}
