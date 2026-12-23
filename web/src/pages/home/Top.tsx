import { useEffect, useState } from 'react';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { getBridge, type DesktopState } from '../../bridge';
import type { RuntimeChildState, RuntimeService, RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { voiceShort } from '../../domain/voiceState';
import i18next from '../../i18n';
import { useDevMode } from '../../shell/devMode';
import { useGo, type NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { chatRuns, switchRoute } from '../../shell/switches';
import { StatusLamp, StatusRow } from '../../ui/game';
import { useKernelRead } from '../overview/kernel';
import type { Box } from './geometry';

/** The lamp's state for each component state: ✓ runs, □ waits, ■ failed, • idle. */
type Lamp = 'ok' | 'paused' | 'failed' | 'idle';

const PROCESS = {
  running: ['ok', 'common:status.running'],
  external: ['ok', 'home:status.process.external'],
  starting: ['idle', 'home:status.process.starting'],
  backoff: ['paused', 'home:status.process.backoff'],
  port_in_use: ['failed', 'home:status.process.portInUse'],
  failed: ['failed', 'home:status.process.failed'],
  stopped: ['idle', 'common:status.notRunning'],
} as const satisfies Record<RuntimeChildState, readonly [Lamp, string]>;

const processState = (state: RuntimeChildState): [Lamp, string] => [PROCESS[state][0], i18next.t(PROCESS[state][1])];

const TTS_LAMP: Record<RuntimeSnapshot['tts']['state'], Lamp> = { ready: 'ok', probing: 'idle', unknown: 'idle', cold: 'paused', unreachable: 'failed', off: 'idle' };

/** What the page's own reads of agentd say. */
export type Conn = 'loading' | 'failed' | 'refused' | 'lost' | 'stale' | 'ok';

const CONN = {
  loading: ['idle', 'common:status.loading'],
  failed: ['failed', 'home:status.conn.failed'],
  refused: ['failed', 'home:status.conn.refused'],
  lost: ['failed', 'home:status.conn.lost'],
  stale: ['failed', 'home:status.conn.stale'],
  ok: ['ok', 'common:status.connected'],
} as const satisfies Record<Conn, readonly [Lamp, string]>;

/** 后台: the process's state, unless it runs and the page's reads of it are not through. */
function backend(state: RuntimeChildState | undefined, conn: Conn): [Lamp, string] {
  if (state && state !== 'running' && state !== 'external') return processState(state);
  return conn !== 'ok' || !state ? [CONN[conn][0], i18next.t(CONN[conn][1])] : processState(state);
}

/** A plug-in's service: not set up, an address that took or refused a connection, or the process the shell runs for it. */
function service(s: RuntimeService): [Lamp, string] {
  if (s.mode === 'off') return ['paused', i18next.t('common:status.notSetUp')];
  if (s.mode === 'url') {
    if (s.reachable === null) return ['idle', i18next.t('common:status.loading')];
    return s.reachable ? ['ok', i18next.t('common:status.connected')] : ['failed', i18next.t('common:status.cantConnect')];
  }
  return s.state ? processState(s.state.kind) : ['idle', i18next.t('common:status.loading')];
}

/** 屏幕感知 from the desktop state her wheel reads: the shell drops `pausedUntil` once it has passed and holds `meeting` while
 *  quiet lasts. Undefined while it is on and no state has come. */
function observing(on: boolean, s: DesktopState | null): [Lamp, string] | undefined {
  if (!on) return ['idle', i18next.t('common:status.off')];
  if (!s) return undefined;
  if (s.pausedUntil != null) return ['paused', i18next.t('home:status.observe.pausedUntil', { time: formatClock(s.pausedUntil) })];
  return s.meeting ? ['paused', i18next.t('common:status.paused')] : ['ok', i18next.t('home:status.observe.watching')];
}

/** `/character/runtime` codes that pass on their own (a scan or sign-in check under way) or that are no fault of the
 *  engine (no character yet): no tab for those. */
const KERNEL_WAIT: ReadonlySet<string> = new Set(['runtime_discovery_pending', 'runtime_probe_pending', 'product_login_checking', 'login_pending', 'character_context_unavailable']);
const KERNEL_SIGN_IN: ReadonlySet<string> = new Set(['native_login_required', 'product_login_required', 'sign_in_required', 'login_denied', 'login_timeout', 'login_rejected', 'login_failed', 'acp_auth_required']);
const KERNEL_NOT_SET: ReadonlySet<string> = new Set([
  'product_login_not_selected', 'select_model', 'pi_provider_model_required', 'pi_connection_missing', 'acp_agent_missing', 'missing_api_key',
  'missing_anthropic_api_key', 'missing_provider_api_key', 'credentials_missing', 'provider_profile_requires_api_key',
]);

/** AI 引擎 while the chat route cannot answer: not signed in, not set up, or else unavailable; undefined while it can. */
function kernel(chat: { ready: boolean; error: string | null } | undefined): [Lamp, string] | undefined {
  if (!chat || chat.ready || (chat.error && KERNEL_WAIT.has(chat.error))) return undefined;
  const why = chat.error && KERNEL_SIGN_IN.has(chat.error) ? 'home:status.kernel.signIn' : chat.error && KERNEL_NOT_SET.has(chat.error) ? 'common:status.notSetUp' : 'common:status.unavailable';
  return ['failed', i18next.t(why)];
}

/** The plug-ins other than 语音 (a tab of its own) that run on a service, each with the service its card sets. */
const SERVICE_PLUGINS = PLUGINS.flatMap((p) => (p.id === 'voice' ? [] : p.required_services.slice(0, 1).map((svc) => ({ id: p.id, svc }))));

/** The components the shell runs, each with its state, across the top of the watch, then each plug-in on that runs on a
 *  service; without app.runtime, 后台 alone; last 屏幕感知; AI 引擎 before them all while chat cannot run.
 *  A tab goes where its state is set: AI 引擎, 语音, the services and 屏幕感知 to their settings,
 *  后台 and 角色 to their 诊断 row in 开发者模式 only, as the console's cells do. */
export function Status({ box, conn }: { box: Box; conn: Conn }) {
  const [rt] = useRuntimeSnapshot();
  const plugins = usePlugins();
  const dev = useDevMode();
  const go = useGo();
  const [desk, setDesk] = useState<DesktopState | null>(null);
  useEffect(() => getBridge().desktop.onState(setDesk), []);
  // The read is off with chat, but the shared entry another page read stays: plugin_off there is no fault.
  const chat = useKernelRead(null, (r) => r.routes.chat).data;
  const engine = chatRuns(plugins) ? kernel(chat) : undefined;
  const rows: Array<[string, [Lamp, string], NavTarget | null]> = [];
  // First: a row too long for one line wraps its last tabs onto a line over it.
  if (engine) rows.push([i18next.t('home:status.kernel.label'), engine, { page: 'settings', group: 'kernel' }]);
  rows.push([i18next.t('home:status.backend'), backend(rt?.processes.agentd.state, conn), dev ? { page: 'diag', item: 'agentd' } : null]);
  if (rt) {
    rows.push(
      // Her page holds 显示角色.
      rt.visibility.hidden
        ? [i18next.t('common:nav.operator'), ['idle', i18next.t('home:status.process.hidden')], { page: 'character' }]
        : [i18next.t('common:nav.operator'), processState(rt.processes.avatar.state), dev ? { page: 'diag', item: 'avatar' } : null],
      [i18next.t('plugins:voice'), [TTS_LAMP[rt.tts.state], voiceShort(rt.tts.state, rt.tts.reason)], { page: 'features', item: 'tts' }],
    );
    // The shell does not know whether the app's own service (应用内置) is installed.
    for (const p of SERVICE_PLUGINS) if (plugins[p.id] && rt.services[p.svc].mode !== 'app') rows.push([i18next.t(`plugins:${p.id}`), service(rt.services[p.svc]), { page: 'features', item: `svc_${p.svc}` }]);
  }
  const seeing = observing(plugins.screen_awareness, desk);
  if (seeing) rows.push([i18next.t('plugins:screen_awareness'), seeing, switchRoute('screen_awareness')]);
  return (
    <StatusRow
      box={box}
      items={rows.map(([name, [tone, state], to]) => ({
        name,
        failed: tone === 'failed',
        state: <StatusLamp size="sm" state={tone} label={state} />,
        ...(to ? { onClick: () => go(to) } : {}),
      }))}
    />
  );
}
