import type {
  AvatarDetails,
  AvatarState,
  AvatarStats,
  Capabilities,
  ComputerUseState,
  AgenticComplexBridge,
  GlassRect,
  MotionPlaylist,
  PermissionState,
  ProcessState,
  RuntimeSnapshot,
  SettingId,
  SettingValue,
  StreamEvent,
  SupervisorTarget,
  Surface,
  Unsubscribe,
} from '../protocol';
import {
  type CharacterExpression, type CharacterOps, type PackageCandidate, type PackageCheckResult, type PackageImportRequest,
  type PackageInstallResult, type PackageOutcome,
} from '../character';
import type { MockRoute } from '../../mock/types';
import { chatRoutes } from '../../mock/chat';
import { COMPONENTS_IN_USE } from '../../mock/components';
import { fakeAnnotate, fakeCamera, fakeCards, fakeGrant, fakeResize, PHOTO_DEMO } from './overlays';
import { mockRoutes } from '../../mock';
import { BOARD_MOTIONS, MOTIONS } from '../../mock/character';
import { PRESENCE_ROLE } from '../../mock/fixtures/sessions';
import { CHARACTER_LAYERS, CHARACTER_LOOKS, CHARACTERS, GENDERS, NO_VOICE, NOW, PACKAGE_FACTS, PIPELINE, RENDER_STATS, SWITCH_REJECT } from '../../mock/fixtures';
import { boardRoutes as boardBriefRoutes } from '../../mock/briefDay';
import { boardModRoutes } from '../../mock/modSettings';
import { CAPABILITIES } from '../../mock/diag';
import { onTableChange } from '../../mock/play';
import { TABLE_EVENT } from '../../surfaces/desktop/cards/api';
import { lookDemoItems } from '../../mock/look';
import { demoNative, demoPlugins } from '../../mock/settings';
import { pluginsBody, USER_PLUGIN, userPluginStore } from '../../mock/plugins';
import { stackPush } from '../../mock/stack';
import { pluginState } from '../../shell/plugins';
import { pinClock } from '../clock';
import { hashQuery } from '../../ui/pageQuery';
import ops from '../../../../protocol/ui-bridge/ops.json' with { type: 'json' };
import onboardingOps from '../../../../protocol/ui-bridge/onboarding-ops.json' with { type: 'json' };
import { createDispatcher } from './agentd';
import { createFakeDesktop, inboxRoutes } from './desktop';
import { exampleRoutes } from './endpoints';
import { playOnce, replyScript } from './feed';
import { createFakeGuide } from './guide';
import { fakeImports } from './imports';
import { fakeLogs } from './logs';
import { fakeHistory, fakeUsage } from './processHistory';
import { fakeMotion, guardCharacter } from './motion';
import { motionGroupRoutes } from './motionGroups';
import { createFakeOnboarding } from './onboarding';
import { fakeOutfit } from './outfit';
import { FAKE_RUNNING, releaseMailRoutes } from './releaseMail';
import { fakeServices } from './services';
import { traceEventRoutes } from './traceEvents';
import { voiceRoutes } from './voice';
import type { PermissionKind } from '../../../../protocol/ui-bridge/shell.mts';
import { MOTION_PROMPT_MAX } from '../../../../protocol/ui-bridge/motion.mts';
import { HTML_LANG, isUiLanguage, systemLanguage } from '../../../../protocol/i18n/language.mts';

pinClock(NOW);
// Page demo fillers: each file in ./demos sets up its page's demo data when the fake bridge loads.
import.meta.glob('./demos/*.ts', { eager: true });

/** Every op of `AgenticComplexBridge`, from protocol/ui-bridge/ops.json and onboarding-ops.json. */
const BRIDGE_OPS: readonly string[] = [...ops.ops, ...onboardingOps.ops];
/** Ops each surface may send. */
const SURFACE_OPS: Readonly<Record<Surface, readonly string[]>> = ops.surfaces;
/** Void ops sent without waiting for the reply. */
const SYNC_OPS: readonly string[] = ops.kinds.sync;
/** A `'host:…'` bit is on only when the native host has what it names. */
const SURFACE_CAPABILITIES: Readonly<Record<Surface, Readonly<Record<string, boolean | string>>>> = ops.capabilities;

export interface FakeBridgeOptions {
  surface: Surface;
  /** Freeze timers and streams (URL `still=1`). */
  still?: boolean;
  routes?: MockRoute[];
  capabilities?: Partial<Capabilities>;
}

/** The shell's capability bits for a surface; the fake host always has an avatar, and it loops actions. */
function nativeCapabilities(surface: Surface): Capabilities {
  const bits = SURFACE_CAPABILITIES[surface];
  return Object.fromEntries(Object.entries(bits).map(([key, bit]) => [key, typeof bit === 'string' || bit === true])) as unknown as Capabilities;
}

/** The shell's hook install steps with placeholder launch paths. */
const FAKE_HOOK_INSTALLER = "'/path/to/runtime/python/bin/python3' '/path/to/agentd/tools/install_hooks.py' --hook-script '/path/to/support/bin/agentic-complex-hook' --url http://127.0.0.1:8765 --token-file '/path/to/state/hook.token'";
const FAKE_HOOK_INSTALL_STEPS = [
  { label: '预览将修改的项', command: `${FAKE_HOOK_INSTALLER} --dry-run`, terminal: true },
  { label: '确认并执行安装', command: FAKE_HOOK_INSTALLER, terminal: true },
];

/** The shell's stub for an op the surface may not send. */
function refused(op: string): (...args: unknown[]) => unknown {
  if (/\.(subscribe|on[A-Z]\w*)$/.test(op)) return () => none;
  if (SYNC_OPS.includes(op)) return () => {};
  return () => Promise.reject(Object.assign(new Error(`op_not_allowed: ${op}`), { code: 'op_not_allowed', detail: op }));
}

/** Replaces every op outside `SURFACE_OPS[surface]` with its `refused` stub. */
function gate(bridge: AgenticComplexBridge, surface: Surface): AgenticComplexBridge {
  const allowed = new Set(SURFACE_OPS[surface]);
  const gated: Record<string, unknown> = { ...bridge };
  for (const op of BRIDGE_OPS) {
    if (allowed.has(op)) continue;
    const path = op.split('.');
    let node = gated;
    for (const key of path.slice(0, -1)) node = node[key] = { ...(node[key] as object) } as Record<string, unknown>;
    node[path[path.length - 1] as string] = refused(op);
  }
  return gated as unknown as AgenticComplexBridge;
}

const PERMISSION_KINDS: readonly PermissionKind[] = ['accessibility', 'screenRecording', 'microphone', 'automation', 'browserAutomation', 'inputMonitoring', 'notifications'];

/** `perms=denied:screenRecording,accessibility` in the page address: those kinds in that state; `granted:all` every kind; `;` between groups. */
function demoPermissions(q: string | null): Partial<Record<PermissionKind, PermissionState>> {
  return Object.fromEntries((q ?? '').split(';').filter(Boolean).flatMap((group) => {
    const [state, kinds = ''] = group.split(':') as [PermissionState, string?];
    const picked = kinds === 'all' ? PERMISSION_KINDS : PERMISSION_KINDS.filter((k) => kinds.split(',').includes(k));
    return picked.map((k) => [k, state]);
  }));
}

/** What a desktop panel told native, as a window event so e2e specs can watch it. */
function sent(op: string, arg: unknown, glass?: GlassRect[]) {
  window.dispatchEvent(new CustomEvent('agentic-complex-fake-op', { detail: glass ? { op, arg, glass } : { op, arg } }));
}

const done = async (): Promise<void> => {};
const none: Unsubscribe = () => {};

/** The host's render stats over the fixture minute; it sends none for the suspended seconds. */
const FAKE_STATS: AvatarStats[] = RENDER_STATS.flatMap((s) => {
  if (s.fps == null) return [];
  const stats: AvatarStats = { at: s.at, fps: s.fps, frameMs: Math.round((1000 / s.fps) * 10) / 10, cpuPercent: 18, gpuLoad: null };
  if (s.p95_ms != null) stats.frameMsP95 = s.p95_ms;
  if (s.gpu_ms != null) stats.gpuMs = s.gpu_ms;
  return [stats];
});

function fakeDetails(suspended: boolean): AvatarDetails {
  return {
    renderer: 'metal',
    build: '3f9c2a71d0b4e8c5a6f1',
    pipeline: {
      character: 'voice_a',
      appearance: 'default',
      fallbackRequested: null,
      ssaa: 2,
      shadowResolution: 2048,
      outline: 'on',
      unsupported: [],
      fpsRequested: PIPELINE.fps_target,
      fpsTarget: PIPELINE.fps_target,
      suspended: suspended ? 'screen_sleep' : null,
      gpuAllocatedMB: PIPELINE.gpu_allocated_mb,
      framesSubmitted: 318_442,
      clip: 'idle_breathe',
      error: null,
    },
    placement: { x: 1520, y: 84, scale: 1 },
    livePose: true,
  };
}

/** `demo=voice-503`: the TTS answers 503; `demo=voice-keychain`: its token could not be read, so agentd runs text only. */
const TTS_DEMO: Readonly<Record<string, RuntimeSnapshot['tts']>> = { 'voice-503': { provider: 'remote-ws', state: 'unreachable', reason: 'probe:http_503', retry_after_s: null }, 'voice-keychain': { provider: 'none', state: 'off', reason: 'secret_store_unavailable', retry_after_s: null } };

function runtimeSnapshot(
  revision: number,
  processes: Record<SupervisorTarget, ProcessState>,
  avatar: AvatarState,
  character: string,
  services: RuntimeSnapshot['services'],
): RuntimeSnapshot {
  const process = (p: ProcessState | null) => ({
    state: p ? 'running' as const : 'stopped' as const, pid: p?.pid ?? null, backoff: null, reason: null, stage: null, code: null, detail: null,
  });
  return {
    revision,
    phase: 'interactive',
    config_error: null,
    processes: { agentd: process(processes.agentd), avatar: process(processes.avatar) },
    character: { current: character, shown: character, agentd: character, pending: null, switching: false, failure: null },
    visibility: { hidden: !avatar.visible, reason: null, fullscreen_hidden: false, click_through_all: avatar.clickThroughAll },
    tts: TTS_DEMO[hashQuery().get('demo') ?? ''] ?? { provider: 'none', state: 'off', reason: 'not_configured', retry_after_s: null },
    services,
    degraded: [],
  };
}

/** A package's emotion poses her face can show, named as the game names them. */
const FAKE_MOODS = ['happym', 'happyl', 'happysquinta', 'seriousa', 'thinkcloseeyesa', 'sads', 'sadm', 'sadl', 'angrym', 'angryl',
  'surprisedsb', 'surprisedlb', 'worrieda', 'puzzlea', 'confidencea', 'shya', 'afraids', 'afraidl', 'tsunderea', 'sleepy'];
const fakeExpressions = (): CharacterExpression[] => FAKE_MOODS.map((key) => ({ id: `data_facialmorph_emotion_${key}`, name: key }));

/** The installed packages' versions, as the check below sees them. */
const FAKE_VERSIONS: Readonly<Record<string, string>> = { si: '1.2.105', voice_a: '1.0.3', cedar: '1.1.0', argentflow: '1.0.26' };
/** The installed packages' sizes. */
const FAKE_BYTES: Readonly<Record<string, number>> = { si: 431030272, voice_a: 289406976, cedar: 153092096, argentflow: 268435456 };
/** `pkg=damaged` in the page address: the library also holds a package that cannot be read. */
const DAMAGED = { id: 'unnamed', name: '未命名角色包', en: 'UNKNOWN', damaged: true, appearances: [], active: false, voice: false };
/** A preview built with `VITE_AC_ART=1` serves the demo roster's art under `characters/<id>/`; without it there is none to ask for. */
const DEMO_ART = import.meta.env.VITE_AC_ART === '1';
const art = (id: string, file: string) => (DEMO_ART ? { [file]: `characters/${id}/${file}.png` } : {});
const thumb = (id: string, look: string) => (DEMO_ART ? { thumb: `characters/${id}/looks/${look}.png` } : {});

/** `character.importPackage`. A check: as if the folder held a new character with a long name, a newer 祀, the installed 陈千语, an older 佩丽卡 and an archive without character.json;
 *  an install reports as Electron does and leaves the fake roster as it is. */
function fakePackageImport(progressed: ReturnType<typeof fakeImports>['progressed'], still: boolean): CharacterOps['importPackage'] {
  const folder = '/Users/demo/Downloads/角色';
  const none = { outfits: 0, motions: 0 };
  const candidates: PackageCandidate[] = [
    { index: 0, source: `${folder}/aurora.acchar`, file: 'aurora.acchar', id: 'aurora', name: '示例丁_character_package_exported_from_the_mod_workbench_v2.3.1_with_all_motions_and_outfits',
      incomingVersion: '1.0.0', installedVersion: null, relation: 'new', installedImports: none, chainsLost: false },
    { index: 1, source: `${folder}/si.acchar`, file: 'si.acchar', id: 'si', name: '祀', incomingVersion: '1.2.116', installedVersion: '1.2.105', relation: 'newer',
      installedImports: { outfits: 2, motions: 2 }, chainsLost: true },
    { index: 2, source: `${folder}/cedar.acchar`, file: 'cedar.acchar', id: 'cedar', name: '陈千语',
      incomingVersion: '1.1.0', installedVersion: '1.1.0', relation: 'same', installedImports: { outfits: 1, motions: 1 }, chainsLost: false },
    { index: 3, source: `${folder}/voice_a.acchar`, file: 'voice_a.acchar', id: 'voice_a', name: '佩丽卡',
      incomingVersion: '1.0.1', installedVersion: '1.0.3', relation: 'older', installedImports: none, chainsLost: false },
    { index: 4, source: `${folder}/notes.acchar`, file: 'notes.acchar', error: 'missing_character_definition' },
  ];
  let token: string | null = null;
  const run = async (request: PackageImportRequest): Promise<PackageCheckResult | PackageInstallResult> => {
    if (request.step === 'check') {
      token = `fake-${Math.random().toString(36).slice(2)}`;
      return { ok: true, token, candidates };
    }
    if (request.token !== token) return { ok: false, reason: '识别结果已失效，请重新导入' };
    token = null;
    const asked = new Map(request.items.map((i) => [i.index, i.replace]));
    const step = (c: PackageCandidate) => ('error' in c ? c.error : !asked.has(c.index) ? 'not_selected' : c.relation === 'same' ? 'same'
      : c.relation !== 'new' && !asked.get(c.index) ? 'not_replaced' : null);
    const todo = candidates.filter((c) => step(c) === null);
    for (const [i, c] of todo.entries()) await progressed('package', `第 ${i + 1}/${todo.length} 个：${'error' in c ? c.file : c.name}`, still ? 0 : 1500, () => null);
    const results: PackageOutcome[] = candidates.map((c) => {
      const base = { index: c.index, source: c.source, name: 'error' in c ? c.file : c.name, id: 'error' in c ? null : c.id };
      const reason = step(c);
      return reason === null ? { ...base, outcome: 'installed' } : { ...base, outcome: 'error' in c ? 'failed' : 'skipped', reason };
    });
    return { ok: true, results };
  };
  return run as CharacterOps['importPackage'];
}

export function createFakeBridge(opts: FakeBridgeOptions): AgenticComplexBridge {
  const still = opts.still ?? hashQuery().get('still') === '1';
  const listeners = new Set<(e: StreamEvent) => void>();
  const chat = chatRoutes({
    present: () => character,
    said: (line) => playOnce(replyScript(line), still, (e) => listeners.forEach((l) => l(e))),
    board: hashQuery().get('board') === '1',
  });
  // agentd runs the plug-ins of this fake's config.json, as `settings.read` reports them.
  // `voice=slow` in the page address: a machine her voice would be slow on.
  const capabilities: MockRoute = { method: 'GET', path: '/capabilities', handler: () => ({ status: 200, body: { ...CAPABILITIES, items: { ...CAPABILITIES.items, ...lookDemoItems() }, plugins: pluginState({ ...plugins, ...demoPlugins(hashQuery().get('plugins')), ...saved }),
    voice_slow: hashQuery().get('voice') === 'slow' } }) };
  // Only remember presence in the browser demo. Never retain a typed credential.
  let liveKey = false;
  let liveOn = false;
  const liveRoutes: MockRoute[] = [
    { method: 'GET', path: '/live/key', handler: () => ({ status: 200, body: { has_key: liveKey } }) },
    { method: 'POST', path: '/live/key', handler: ({ body }) => {
      liveKey = typeof (body as { api_key?: string })?.api_key === 'string';
      return { status: 200, body: { has_key: liveKey } };
    } },
    { method: 'GET', path: '/live/state', handler: () => ({ status: 200, body: { on: liveOn, receiving: false, ended: null } }) },
    { method: 'POST', path: '/live/test', handler: () => ({ status: 200, body: { ok: liveKey } }) },
    { method: 'POST', path: '/live/start', handler: () => {
      liveOn = true;
      return { status: 200, body: { on: liveOn, receiving: false, ended: null } };
    } },
    { method: 'POST', path: '/live/stop', handler: () => {
      const stopped = liveOn;
      liveOn = false;
      return { status: 200, body: { stopped } };
    } },
  ];
  // `userPlugins=0` in the page address: none of the user's own installed yet.
  const users = userPluginStore(hashQuery().get('userPlugins') === '0' ? [] : [USER_PLUGIN]);
  const pluginRoutes: MockRoute[] = [
    { method: 'GET', path: '/plugins', handler: () => ({ status: 200, body: pluginsBody(pluginState({ ...plugins, ...demoPlugins(hashQuery().get('plugins')), ...saved }), hashQuery().get('feature'), liveKey, users.list()) }) },
    { method: 'POST', path: '/plugins/install', handler: () => ({ status: 200, body: users.stage() }) },
    { method: 'POST', path: '/plugins/install/:token', handler: ({ params, body }) => {
      const found = users.decide(params.token ?? '', (body as { confirm?: unknown })?.confirm === true);
      return found == null ? { status: 404, body: { error: 'unknown_token' } } : { status: 200, body: found === 'cancelled' ? { cancelled: true } : { plugin: found } };
    } },
    { method: 'PUT', path: '/plugins/:id', handler: ({ params, body }) => {
      const found = users.set(params.id ?? '', body as { on?: boolean; settings?: Record<string, unknown> });
      return found ? { status: 200, body: found } : { status: 404, body: { error: 'unknown_plugin' } };
    } },
    { method: 'DELETE', path: '/plugins/:id', handler: ({ params }) =>
      (users.remove(params.id ?? '') ? { status: 200, body: { removed: params.id } } : { status: 404, body: { error: 'unknown_plugin' } }) },
    { method: 'POST', path: '/plugins/:id/actions/:action', handler: ({ params }) => ({ status: 202, body: { line_id: `plugin-${params.action}`, generation: 1, trace_id: 'demo-plugin' } }) },
  ];
  const request = createDispatcher([...exampleRoutes, ...mockRoutes, ...(hashQuery().get('board') === '1' ? [...boardModRoutes, ...boardBriefRoutes] : []), ...chat, ...motionGroupRoutes, ...traceEventRoutes, ...releaseMailRoutes(), ...voiceRoutes(() => hashQuery().get('demo')), capabilities, ...pluginRoutes, ...liveRoutes, ...inboxRoutes(hashQuery), ...(opts.routes ?? [])], () => character);
  const avatar: AvatarState = {
    running: true, visible: true, scale: 1, clickThroughAll: false, speaking: false,
    // `look=<appearance id>` in the page address: she opens wearing it.
    characterId: 'voice_a', appearanceId: hashQuery().get('look') ?? 'default',
  };
  // Kept beside `avatar`: `avatar.state()` returns AvatarState, which has no such field.
  const computerUse: ComputerUseState = { granted: ['observation'], active: false };
  const processes: Record<SupervisorTarget, ProcessState> = {
    agentd: { state: 'running', pid: 4242, backoff: null, code: null, detail: null, cpuPercent: 3.4, memoryMB: 168, history: fakeHistory(3.4, 168) },
    avatar: { state: 'running', pid: 4343, backoff: null, code: null, detail: null, cpuPercent: 21.6, memoryMB: 1210, history: fakeHistory(21.6, 1210) },
  };
  // agentd's local voice engine, which supervisor.state lists beside them while agentd names its pids.
  const voiceProcesses: Record<'voice' | 'voiceText', ProcessState> = {
    voice: { state: 'running', pid: 4545, backoff: null, code: null, detail: null, cpuPercent: 1.2, memoryMB: 1460, history: fakeHistory(1.2, 1460) },
    voiceText: { state: 'running', pid: 4544, backoff: null, code: null, detail: null, cpuPercent: 0.3, memoryMB: 152, history: fakeHistory(0.3, 152) },
  };
  const desktop = createFakeDesktop(hashQuery, processes, () => computerUse.active);
  // `male=1` in the page address: the roster also holds 明河, a man, and starts on him.
  const male = hashQuery().get('male') === '1';
  let character = male ? 'argentflow' : CHARACTERS.find((c) => c.active)?.id ?? '';
  const removed = new Set<string>(male ? [] : ['argentflow']);
  const mine = guardCharacter(() => character);
  // `board=1` in the page address: the dance library, her setlist, her own motions, the machine's load and the settings open as the mockup draws them.
  const board = hashQuery().get('board') === '1';
  const imports = fakeImports(() => character, board);
  const outfit = fakeOutfit(() => character, avatar, () => hashQuery().get('demo'));
  // One list for every character, as native's `motion_playlist`.
  let playlist: MotionPlaylist = board ? { items: ['mmd_dance_1', 'mmd_dance_2', 'mmd_dance_3'], loop: 'all', speed: 1 } : { items: [], loop: 'off', speed: 1 };
  // `board=1`: the desktop plays the list from its first dance.
  let playing: number | null = board ? 0 : null;
  // The hidden outfit layers last set by `avatar.setLayers`.
  let hiddenLayers: string[] = [];
  // `motion.tryGenerate`'s clips so far.
  let tries = 0;
  const saved: Record<SettingId, SettingValue> = {};
  const services = fakeServices(hashQuery().get('demo'));
  // The plug-ins of the URL the app opened on stay on while it navigates.
  const plugins = demoPlugins(hashQuery().get('plugins'));
  const permissions: Record<PermissionKind, PermissionState> = {
    accessibility: 'granted', screenRecording: 'granted', microphone: 'granted',
    automation: 'denied', browserAutomation: 'notDetermined', inputMonitoring: 'notDetermined', notifications: 'granted',
    ...demoPermissions(hashQuery().get('perms')),
  };
  const runtimeListeners = new Set<(s: RuntimeSnapshot) => void>();
  let revision = 1;
  const runtimeNow = () => runtimeSnapshot(revision, processes, avatar, character, services.runtime());
  // As the shell's replayed push: still freezes timers and streams, not state, so a change goes out then too.
  const publish = () => {
    revision += 1;
    runtimeListeners.forEach((l) => l(runtimeNow()));
  };

  return gate({
    surface: opts.surface,
    platform: 'mac',
    capabilities: { ...nativeCapabilities(opts.surface), ...opts.capabilities },
    language: 'zh-Hans',
    app: {
      // `source=dev`: the app runs a dirty dev deployment.
      info: async () => ({
        version: FAKE_RUNNING.version, buildGit: 'fake', os: 'macOS 26.1.0', loadAverage: 1.42, cores: 10,
        ...(hashQuery().get('source') === 'dev'
          ? { source: 'dev', build: '', devCommit: '09c8967d0a1b2c3d4e5f60718293a4b5c6d7e8f9', devDirty: true, devUiHash: 'f'.repeat(64), devAgentdHash: 'a'.repeat(64) }
          : { source: 'bundle', build: FAKE_RUNNING.build, devCommit: '', devDirty: false, devUiHash: '', devAgentdHash: '' }),
        hookInstallSteps: FAKE_HOOK_INSTALL_STEPS.map((s) => ({ ...s })),
      }),
      action: done,
      look: async () => ({ line_id: 'fake-look', title: 'TextEdit' }),
      lookTarget: async () => ({ window_id: 7, pid: 70, app: 'TextEdit', bundle_id: 'com.apple.TextEdit', title: 'notes.txt' }),
      openQuickInput: done,
      runtime: async () => runtimeNow(),
      onRuntime: (cb) => {
        runtimeListeners.add(cb);
        queueMicrotask(() => runtimeListeners.has(cb) && cb(runtimeNow()));
        return () => void runtimeListeners.delete(cb);
      },
    },
    agentd: {
      request: (method, path, body, headers) => request(method, path, body, headers),
      // `demo=disconnected` or `agentdoff`: agentd is gone while the bridge still serves the last data it read.
      connection: async () => (['disconnected', 'agentdoff'].includes(hashQuery().get('demo') ?? '') ? 'offline' : 'connected'),
    },
    feed: {
      subscribe: (onEvent) => {
        listeners.add(onEvent);
        const offTable = onTableChange((game) => onEvent({ event: TABLE_EVENT, id: null, data: JSON.stringify({ cause: 'timeout', game }) }));
        // `demo=chip-track`: the plan of her run (PRESENCE_ROLE), four steps of five along.
        if (hashQuery().get('demo') === 'chip-track') {
          const steps = ['读取本周提交', '按仓库分组', '汇总改动', '生成提交统计表', '写成周报'].map((text, i) => ({ text, status: i < 3 ? 'completed' : i === 3 ? 'in_progress' : 'pending' }));
          setTimeout(() => onEvent({ event: 'plan', id: null, data: JSON.stringify({ run_id: PRESENCE_ROLE.run_id, revision: 1, title: '整理本周提交周报', steps }) }), 0);
        }
        return () => {
          listeners.delete(onEvent);
          offTable();
        };
      },
    },
    diag: {
      subscribe: () => none,
    },
    supervisor: {
      state: async () => ({ ...processes, ...voiceProcesses }),
      restart: done,
      usage: async () => fakeUsage(board),
    },
    settings: {
      // The demo copy of the native schema; `demo=configerr` rejects like an unreadable config.json, `demo=pending` reads web off, `plugins=` turns plug-ins on.
      schema: async () => Object.values((await demoNative(hashQuery().get('demo'))).rows),
      // `board=1`: 换角色时显示名字动画 off, as the settings mockup draws it.
      read: async () => ({ saved: { ...(await demoNative(hashQuery().get('demo'))).saved, ...plugins, ...demoPlugins(hashQuery().get('plugins')), ...(board ? { switchTitle: false } : {}), ...saved }, statuses: {} }),
      save: async (changes) => {
        Object.assign(saved, changes);
        // As the shell's preload does for 界面语言; 跟随系统 reads the browser's languages.
        const lng = changes.uiLang === 'system' ? systemLanguage(navigator.languages) : changes.uiLang;
        if (isUiLanguage(lng)) document.documentElement.lang = HTML_LANG[lng];
        return { restart: 'none', notApplied: [] };
      },
      confirmDestructive: async () => true,
      previewDestructive: async () => ({
        total: 188,
        counts: { task_understanding: 12, browser_text: 96, typed_values: 0, episodes: 71, facts: 9 },
      }),
      validateHotkey: async () => ({ ok: true }),
      microphones: async () => [
        { id: 'BuiltInMicrophoneDevice', name: 'MacBook Pro 麦克风', isDefault: true },
        { id: 'AppleUSBAudioEngine:Generic:USB Headset:1100000:2', name: 'USB 耳机', isDefault: false },
        { id: 'AirPodsPro-input', name: 'AirPods Pro', isDefault: false },
      ],
      recordHotkey: async () => null,
      wipeLocalData: done,
      desktopShortcut: async () => null,
      onChange: () => none,
    },
    services: { ...services.ops, save: async (id, record) => {
      const result = await services.ops.save(id, record);
      publish();
      return result;
    } },
    components: { list: async () => COMPONENTS_IN_USE.map((c) => ({ ...c })) },
    permissions: {
      status: async () => ({ ...permissions }),
      request: async (kind) => permissions[kind],
      openSettings: done,
      // The grant reads granted once the card has stood a while.
      guide: async (kind) => {
        await new Promise((r) => setTimeout(r, 2500));
        return (permissions[kind] = 'granted');
      },
    },
    onboarding: createFakeOnboarding(),
    guide: createFakeGuide(hashQuery),
    avatar: {
      state: async () => ({ ...avatar }),
      // `demo=suspended`: rendering is paused, so the host reports why and sends no stats.
      details: async () => fakeDetails(hashQuery().get('demo') === 'suspended'),
      setVisible: async (v) => {
        avatar.visible = v;
        publish();
      },
      setScale: async (s) => void (avatar.scale = s),
      keepClearOfMain: async () => {},
      stopSpeech: async () => void (avatar.speaking = false),
      actions: async () => [...(board ? BOARD_MOTIONS : MOTIONS).map((a) => ({ ...a })), ...imports.actions()],
      playAction: done, stopAction: done, controlAction: done, onActionProgress: () => none, ...fakeMotion(() => character),
      setActionSwitches: async (c, switches) => (mine(c), { switches, adjusted: [] }),
      setAppearance: async (id) => void (avatar.appearanceId = id),
      setLayers: async (c, { hide, show }) => {
        mine(c);
        hiddenLayers = [...new Set([...hiddenLayers.filter((id) => !show.includes(id)), ...hide])];
      },
      playPlaylist: async (o) => {
        const start = o?.start ?? 0;
        if (playlist.items[start] === undefined) return { ok: false, reason: 'empty' };
        playing = start;
        return { ok: true };
      },
      stopPlaylist: async () => {
        playing = null;
        return { ok: true };
      },
      playlistState: async () => ({ playing: playing !== null, index: playing, id: playing === null ? null : playlist.items[playing] ?? null }),
      // A browser has no live preview: the stage keeps its art.
      preview: { show: async () => false, hide: done, sequence: async () => false, onProgress: () => none, view: done,
        // `board=1`: the stage preview paused 42 s into the first dance, as the mockup's timeline shows it.
        onPosition: (cb) => {
          if (!board) return none;
          const at = setTimeout(() => cb({ action: 'mmd_dance_1', t: 42, duration: 178, playing: false }), 0);
          return () => clearTimeout(at);
        },
        facial: async () => false, playGenerated: async () => false, control: done },
      onState: () => none,
      onStats: (cb) => {
        // `stats=none`: the renderer has sent nothing yet.
        if (hashQuery().get('demo') === 'suspended' || hashQuery().get('stats') === 'none') return none;
        // `gpu=background|settings`: the renderer reports high GPU load; `gpums=<ms>`: its GPU time per frame.
        const gpu = hashQuery().get('gpu');
        const gpuLoad = gpu === 'background' || gpu === 'settings' ? gpu : null;
        const gpuMs = Number(hashQuery().get('gpums'));
        let live = true;
        queueMicrotask(() => FAKE_STATS.forEach((s) => live && cb({ ...s, gpuLoad, ...(gpuMs > 0 ? { gpuMs } : {}) })));
        return () => void (live = false);
      },
    },
    character: {
      list: async () => [...CHARACTERS.filter((c) => !removed.has(c.id)).map((c) => ({
        ...c, version: FAKE_VERSIONS[c.id], bytes: FAKE_BYTES[c.id], ...PACKAGE_FACTS[c.id], gender: GENDERS[c.id], active: c.id === character, voice: !NO_VOICE.has(c.id), stage: c.id === 'si',
        ...art(c.id, 'head'), ...art(c.id, 'portrait'),
        appearances: [...(CHARACTER_LOOKS[c.id] ?? []).map((l) => ({ ...l, ...(l.kind === 'imported' ? { warnings: [] } : {}), ...thumb(c.id, l.id) })), ...outfit.looks(c.id)],
        ...(c.id === character ? { layers: CHARACTER_LAYERS.map((l) => ({ ...l, visible: !hiddenLayers.includes(l.id) })) } : {}),
      })), ...(hashQuery().get('pkg') === 'damaged' ? [{ ...DAMAGED }] : [])],
      // The fake roster's pictures are already listed.
      onLooks: () => none,
      switchTo: async (id) => {
        if (id === SWITCH_REJECT.id) return { ok: false, stage: SWITCH_REJECT.stage, reason: SWITCH_REJECT.reason };
        character = id;
        avatar.characterId = id;
        // Native keeps the hidden layers per character.
        hiddenLayers = [];
        imports.switched(id);
        publish();
        return { ok: true };
      },
      importPackage: fakePackageImport(imports.progressed, still),
      removePackage: async (id) => {
        if (typeof id !== 'string') return { ok: true, cleanups: [] };
        removed.add(id);
        if (id === character) {
          character = avatar.characterId = CHARACTERS.find((c) => !removed.has(c.id))?.id ?? '';
          publish();
        }
        return { ok: true };
      },
      exportPackage: async (id) => ({ ok: true, file: `/Users/demo/Downloads/${id}-${FAKE_VERSIONS[id] ?? ''}.acchar`, stripped: outfit.looks(id).length }),
      ...imports.motions,
      ...outfit.ops,
      importOutfit: () => imports.progressed('outfit', 'SummerMod', 400, outfit.ops.importOutfit),
      getPlaylist: async (c) => (mine(c), { ...playlist, items: [...playlist.items] }),
      setPlaylist: async (c, p) => (mine(c), (playlist = { ...p, items: [...p.items] }), { ok: true }),
      expressions: async () => fakeExpressions(),
    },
    // As if the motion model took a second for each clip.
    motion: {
      tryGenerate: async (prompt) => {
        if ([...prompt].length > MOTION_PROMPT_MAX) return { ok: false, reason: 'invalid' };
        if (!still) await new Promise((r) => setTimeout(r, 1000));
        tries += 1;
        return { ok: true, id: `gm-${tries.toString(16).padStart(16, '0')}`, seconds: 4 };
      },
    },
    voice: {
      // As if the user picked si-20261130.1.endfield-voice and the service took it.
      importPack: () => imports.progressed('voice', 'si-20261130.1', still ? 0 : 4000, () => ({
        ok: true as const, voiceId: 'si', version: '20261130.1', languages: ['ja', 'zh'], bound: { voiceId: 'si', language: 'zh' },
      })),
    },
    mocap: {
      captureVideo: async (options) => {
        if (!options.handle) return { ok: false, reason: 'invalid_handle' };
        if (!still) await new Promise((r) => setTimeout(r, 800));
        tries += 1;
        return {
          ok: true,
          id: `mc-${tries.toString(16).padStart(16, '0')}`,
          seconds: 2.5,
          frames: 75,
          engine: options.engine === 'gemx_fah' ? 'gemx_fah' : 'instant',
          hasHands: options.includeHands !== false,
          hasFace: options.includeFace !== false,
          faceFrames: options.includeFace === false ? 0 : 62,
          quality: {
            frames: 75,
            fps: 30,
            finger_lateral_max_deg: 0.0,
            self_collision_frames: 0,
            stance_hover_mm: 4.5,
            foot_slide_mm_per_step: 2.1,
            finite: true,
          },
          timingMs: { analyze: 380, retarget: 110, total: 495 },
        };
      },
      listSources: async () => [
        { id: 'screen:1:0', name: '主屏幕', kind: 'screen', thumbnailDataUrl: '' },
        { id: 'window:2:0', name: '浏览器视频窗口', kind: 'window', thumbnailDataUrl: '' },
      ],
      pushFrame: async (options) => ({
        ok: true,
        streamId: options.streamId,
        preview: '',
        dt: .04,
        latencyMs: 42,
        detected: true,
        detectedFace: options.includeFace !== false,
        hasHands: options.includeHands !== false,
        hasFace: options.includeFace !== false,
        faceControls: options.includeFace === false ? 0 : 18,
        delivered: true,
        timingMs: { analyze: 36, retarget: 2.1, total: 38.5 },
      }),
      startLive: async (options) => ({ ok: true, streamId: options.streamId }),
      stopLive: async (options) => ({ ok: true, streamId: options.streamId }),
    },
    mmd: imports.mmd,
    files: {
      // A Breeze reference clip picks `clip=` of the page URL (mock/breezeVoice.ts refuses by its name), else take.wav.
      pickFile: async (o) => (o.purpose === 'voice_reference' ? { handle: 'demo-clip', displayName: hashQuery().get('clip') ?? 'take.wav' }
        : o.purpose === 'plugin_package' ? { handle: 'demo-plugin', displayName: 'polite-rewrite.acplugin' }
        : o.purpose === 'voice_model' ? { handle: 'demo-model', displayName: 'breeze-Q4_K_M.gguf' } : null),
      pickFolder: async () => null,
      saveAgentdExport: async () => false,
    },
    open: { url: done, artifact: done, revealInFinder: done, jumpToSession: done, runInTerminal: done },
    clipboard: { writeText: done },
    logs: fakeLogs(still),
    computerUse: {
      state: async () => ({ ...computerUse, granted: [...computerUse.granted] }),
      stop: async () => void (computerUse.active = false),
      onState: () => none,
    },
    camera: fakeCamera(hashQuery),
    resize: fakeResize(hashQuery),
    grant: fakeGrant(hashQuery),
    cards: fakeCards(hashQuery),
    photo: { onState: (cb) => (cb(PHOTO_DEMO), none), capture: async () => ({ file: `Agentic Complex-${character}-20261116-120000.png` }), copy: done, reveal: done, close: done },
    annotate: fakeAnnotate(hashQuery),
    window: {
      setInteractiveRegions: (r, glass) => sent('window.setInteractiveRegions', r, glass),
      setContentSize: (s) => sent('window.setContentSize', s),
      releaseKey: () => {},
      logInfo: () => {},
      close: () => {},
      // The stack has no main window beside it in a browser, so it navigates to main.html instead.
      openMain: (route) => (opts.surface === 'stack' ? window.location.assign(`main.html#${route}`) : void (window.location.hash = route)),
      onRoute: () => none,
      onVisibility: () => none,
      onPointer: () => none,
      onAnchor: desktop.onAnchor,
    },
    stack: {
      onCards: (cb, onError) => {
        let live = true;
        void Promise.resolve(stackPush(hashQuery())).then((body) => {
          if (!live) return;
          // Native pushes `{error}` on the same channel when its card source stops; the shim routes it to onError.
          if ('error' in body) onError?.(body.error);
          else cb(body);
        });
        return () => void (live = false);
      },
      decide: done,
      collapse: done,
    },
    desktop: {
      ...desktop.desktop,
      // The host starts the live screen, as native's 'collaborate', on the saved scope.
      action: async (name, arg) => {
        if (name === 'collaborate') await request('POST', '/live/start', { scope: 'display', ...(arg ? JSON.parse(arg) : {}) });
        return desktop.desktop.action(name, arg);
      },
    },
  }, opts.surface);
}
