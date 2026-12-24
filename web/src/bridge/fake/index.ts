import type {
  AvatarDetails,
  AvatarStats,
  Capabilities,
  ComputerUseState,
  AgenticComplexBridge,
  GlassRect,
  MotionPlaylist,
  PermissionState,
  RuntimeSnapshot,
  SettingId,
  SettingValue,
  StreamEvent,
  SupervisorTarget,
  Surface,
  Unsubscribe,
} from '../protocol';
import type { CharacterExpression, ExportItem } from '../character';
import type { MockRoute } from '../../mock/types';
import { chatRoutes } from '../../mock/chat';
import { componentsBody, componentsInUse } from '../../mock/components';
import { offerOf } from '../../../../protocol/ui-bridge/components.mts';
import { withQuality } from '../../../../protocol/settings/quality.mts';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { fakeAnnotate, fakeCamera, fakeCards, fakeGrant, fakeResize, PHOTO_DEMO } from './overlays';
import { mockRoutes } from '../../mock';
import { MOTIONS } from '../../mock/character';
import { CHARACTER_LAYERS, CHARACTER_LOOKS, CHARACTERS, GENDERS, NO_VOICE, NOW, PACKAGE_FACTS, PIPELINE, RENDER_STATS, SWITCH_REJECT } from '../../mock/fixtures';
import { CAPABILITIES } from '../../mock/diag';
import { onTableChange } from '../../mock/play';
import { TABLE_EVENT } from '../../surfaces/desktop/cards/api';
import { forgetRuntime } from '../../mock/runtime';
import { demoNative, demoPlugins, forgetModels } from '../../mock/settings';
import { pluginsBody, USER_PLUGIN, userPluginStore } from '../../mock/plugins';
import { pluginState } from '../../shell/plugins';
import { pinClock } from '../clock';
import { hashQuery, pageAsks } from '../../ui/pageQuery';
import { BRIDGE_OPS, opsOfKind, opsOn, SURFACE_CAPABILITIES } from '../../../../protocol/ui-bridge/ops.mts';
import { createDispatcher } from './agentd';
import { fakeCharacterImport } from './characterImport';
import { createFakeDesktop, demoThought, inboxRoutes } from './desktop';
import { playOnce, replyScript } from './feed';
import { createFakeGuide } from './guide';
import { busyFailure, fakeImports } from './imports';
import { fakeLogs } from './logs';
import { fakeHistory, fakeUsage } from './processHistory';
import { fakeMotion, guardCharacter } from './motion';
import { motionGroupRoutes } from './motionGroups';
import { fakeOutfit } from './outfit';
import { FAKE_RUNNING, releaseMailRoutes } from './releaseMail';
import { fakeServices } from './services';
import { voiceRoutes } from './voice';
import type { PermissionKind } from '../../../../protocol/ui-bridge/shell.mts';
import { MOTION_PROMPT_MAX } from '../../../../protocol/ui-bridge/motion.mts';
import i18next from 'i18next';
import { isUiLanguage, systemLanguage } from '../../../../protocol/i18n/language.mts';

pinClock(NOW);

const SYNC_OPS = opsOfKind('sync');

export interface FakeBridgeOptions {
  surface: Surface;
  /** Freeze timers and streams (URL `still=1`). */
  still?: boolean;
  routes?: MockRoute[];
  capabilities?: Partial<Capabilities>;
}

/** The shell's capability bits for a surface; the fake host always has an avatar, and it loops actions; like a macOS or
 *  `--config` launch it keeps no desktop shortcut. */
function nativeCapabilities(surface: Surface): Capabilities {
  const bits = SURFACE_CAPABILITIES[surface];
  return { ...Object.fromEntries(Object.entries(bits).map(([key, bit]) => [key, typeof bit === 'string' || bit === true])), desktopShortcut: false } as unknown as Capabilities;
}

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

/** Replaces every op `surface` may not call with its `refused` stub. */
function gate(bridge: AgenticComplexBridge, surface: Surface): AgenticComplexBridge {
  const allowed = opsOn(surface);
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

function sent(op: string, arg: unknown, glass?: GlassRect[]) {
  window.dispatchEvent(new CustomEvent('agentic-complex-fake-op', { detail: glass ? { op, arg, glass } : { op, arg } }));
}

const done = async (): Promise<void> => {};
const none: Unsubscribe = () => {};

/** The host's render stats over the fixture minute; it sends none for the suspended seconds. */
const FAKE_STATS: AvatarStats[] = RENDER_STATS.flatMap((s) => {
  if (s.fps == null) return [];
  const stats: AvatarStats = { at: s.at, fps: s.fps, gpuLoad: null };
  if (s.p95_ms != null) stats.frameMsP95 = s.p95_ms;
  if (s.gpu_ms != null) stats.gpuMs = s.gpu_ms;
  return [stats];
});

function fakeDetails(): AvatarDetails {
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
      suspended: null,
      gpuAllocatedMB: PIPELINE.gpu_allocated_mb,
      framesSubmitted: 318_442,
      clip: 'idle_breathe',
      error: null,
    },
    placement: { x: 1520, y: 84, scale: 1 },
    livePose: true,
  };
}

/** `update=found|downloading|ready` in the page address: what 关于 offers. */
function fakeUpdate(): RuntimeSnapshot['update'] {
  const state = hashQuery().get('update');
  return state === 'found' || state === 'downloading' || state === 'ready' ? { version: '0.3.0', state, fraction: state === 'downloading' ? 0.42 : 0 } : null;
}

function runtimeSnapshot(
  processes: Pick<RuntimeSnapshot['processes'], SupervisorTarget>,
  hidden: boolean,
  character: string,
  avatar: RuntimeSnapshot['avatar'],
  services: RuntimeSnapshot['services'],
  installs: RuntimeSnapshot['installs'],
): RuntimeSnapshot {
  return {
    config_error: null,
    config_broke: null,
    // `demo=disconnected`: agentd is gone while the bridge still serves the last data it read.
    agentd_connection: hashQuery().get('demo') === 'disconnected' ? 'offline' : 'connected',
    processes: { ...processes, helper: null },
    character: { current: character, shown: character, switching: false, gender: GENDERS[character] ?? null },
    visibility: { hidden },
    avatar: { ...avatar },
    tts: { state: 'off', reason: 'not_configured' },
    services,
    installs,
    restarting: [],
    restart_waits: [],
    update: fakeUpdate(),
  };
}

/** A package's emotion poses her face can show, named as the game names them. */
const FAKE_MOODS = ['happym', 'happyl', 'happysquinta', 'seriousa', 'thinkcloseeyesa', 'sads', 'sadm', 'sadl', 'angrym', 'angryl',
  'surprisedsb', 'surprisedlb', 'worrieda', 'puzzlea', 'confidencea', 'shya', 'afraids', 'afraidl', 'tsunderea', 'sleepy'];
const fakeExpressions = (): CharacterExpression[] => FAKE_MOODS.map((key) => ({ id: `data_facialmorph_emotion_${key}`, name: key }));

const FAKE_VERSIONS: Readonly<Record<string, string>> = { si: '1.2.105', voice_a: '1.0.3', cedar: '1.1.0' };
const FAKE_BYTES: Readonly<Record<string, number>> = { si: 431030272, voice_a: 289406976, cedar: 153092096 };
/** `pkg=damaged` in the page address: the library also holds a package that cannot be read. */
const DAMAGED = { id: 'unnamed', name: '未命名角色包', en: 'UNKNOWN', damaged: true, appearances: [], active: false, voice: false };
/** `pkg=unloadable` in the page address: the renderer did not load 祀's package. */
const UNLOADABLE = { si: { loadFailure: { code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in characters\\si' } } } as const;
/** A preview built with `VITE_AC_ART=1` serves the demo roster's art under `characters/<id>/`; without it there is none to ask for. */
const DEMO_ART = import.meta.env.VITE_AC_ART === '1';
const art = (id: string, file: string) => (DEMO_ART ? { [file]: `characters/${id}/${file}.png` } : {});
const thumb = (id: string, look: string) => (DEMO_ART ? { thumb: `characters/${id}/looks/${look}.png` } : {});

export { guideDemo } from './guideDemo';

const EXPORT_SAMPLE: ExportItem[] = [
  { kind: 'motion', id: 'generated_wave', name: '挥手致意' }, { kind: 'dance', id: 'mmd_jile', name: '极乐净土' }, { kind: 'music', id: 'mmd_jile', name: '极乐净土' },
];

export function createFakeBridge(opts: FakeBridgeOptions): AgenticComplexBridge {
  const still = opts.still ?? hashQuery().get('still') === '1';
  forgetRuntime();
  forgetModels();
  const listeners = new Set<(e: StreamEvent) => void>();
  const chat = chatRoutes({
    present: () => character,
    said: (line) => playOnce(replyScript(line), still, (e) => listeners.forEach((l) => l(e))),
  });
  // agentd runs the plug-ins of this fake's config.json, as `settings.read` reports them.
  const capabilities: MockRoute = { method: 'GET', path: '/capabilities', handler: () => ({ status: 200, body: { ...CAPABILITIES, plugins: pluginState({ ...plugins, ...demoPlugins(hashQuery().get('plugins')), ...saved }), voice_slow: false } }) };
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
  const users = userPluginStore([USER_PLUGIN]);
  const pluginRoutes: MockRoute[] = [
    { method: 'GET', path: '/plugins', handler: () => ({ status: 200, body: pluginsBody(pluginState({ ...plugins, ...demoPlugins(hashQuery().get('plugins')), ...saved }), hashQuery().get('feature'), liveKey, users.list()) }) },
    { method: 'POST', path: '/plugins', handler: ({ body }) => ({ status: 200, body: users.make(body as Parameters<typeof users.make>[0]) }) },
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
  let hidden = false;
  const avatar: RuntimeSnapshot['avatar'] = { character: 'voice_a', appearance: 'default', scale: 1, speaking: false, gpu_load: null };
  const gpu = hashQuery().get('gpu');
  if (gpu === 'background' || gpu === 'settings') avatar.gpu_load = gpu;
  // `demo=computer-use`: a session acting with two scopes.
  const computerUse: ComputerUseState = hashQuery().get('demo') === 'computer-use' ? { granted: ['observation', 'control'], active: true } : { granted: ['observation'], active: false };
  const running = { state: 'running' as const, backoff: null, reason: null, code: null, detail: null };
  // `agentd=failed`: the shell could not bring agentd back.
  const agentd = hashQuery().get('agentd') === 'failed' ? { ...running, state: 'failed' as const, pid: null, code: 'crash_loop' } : { ...running, pid: 4242 };
  const processes = { agentd, avatar: { ...running, pid: 4343 } };
  const desktop = createFakeDesktop(hashQuery, () => runtimeNow());
  let character = CHARACTERS.find((c) => c.active)!.id;
  const removed = new Set<string>();
  const mine = guardCharacter(() => character);
  const imports = fakeImports(() => character);
  const outfit = fakeOutfit(() => character, avatar, hashQuery().get('outfit') === 'waiting');
  const motionSwitches: Record<string, Record<string, boolean>> = {};
  const switchRoute: MockRoute = { method: 'GET', path: '/behavior/action_switches', handler: () => ({ status: 200, body: { switches: motionSwitches[character] ?? {}, adjusted: [],
    clips: Object.fromEntries(MOTIONS.map((a) => [a.id, a.clips ?? []])), titles: {} } }) };
  const importing = fakeCharacterImport(imports.progressed, still, hashQuery);
  const request = createDispatcher([...mockRoutes, ...chat, ...motionGroupRoutes, ...releaseMailRoutes(), ...voiceRoutes(), capabilities, ...pluginRoutes, ...liveRoutes, ...inboxRoutes((inbox) => listeners.forEach((l) => l({ event: 'inbox', id: null, data: JSON.stringify(inbox) }))), switchRoute, ...importing.routes, ...(opts.routes ?? [])], () => character);
  // One list for every character, as native's `motion_playlist`.
  let playlist: MotionPlaylist = { items: [], loop: 'off', speed: 1 };
  let playing: number | null = null;
  // The hidden outfit layers last set by `avatar.setLayers`, per character as native keeps them.
  const hiddenLayers: Record<string, string[]> = {};
  let tries = 0;
  const saved: Record<SettingId, SettingValue> = {};
  const services = fakeServices();
  // The plug-ins of the URL the app opened on stay on while it navigates.
  const plugins = demoPlugins(hashQuery().get('plugins'));
  const permissions: Record<PermissionKind, PermissionState> = {
    accessibility: 'granted', screenRecording: 'granted', microphone: 'granted',
    automation: 'denied', browserAutomation: 'notDetermined', inputMonitoring: 'notDetermined', notifications: 'granted',
    ...demoPermissions(hashQuery().get('perms')),
  };
  const runtimeListeners = new Set<(s: RuntimeSnapshot) => void>();
  const installs: RuntimeSnapshot['installs'] = {};
  const runtimeNow = () => runtimeSnapshot(processes, hidden, character, avatar, services.runtime(), { ...installs });
  // As the shell's replayed push: still freezes timers and streams, not state, so a change goes out then too.
  const publish = () => runtimeListeners.forEach((l) => l(runtimeNow()));

  return gate({
    surface: opts.surface,
    platform: 'mac',
    capabilities: { ...nativeCapabilities(opts.surface), ...opts.capabilities },
    onLanguage: (cb) => cb('zh-Hans'),
    app: {
      info: async () => ({
        version: FAKE_RUNNING.version, build: FAKE_RUNNING.build, buildGit: 'fake', os: 'macOS 26.1.0', cores: 10,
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
    agentd: { request: (method, path, body, headers) => request(method, path, body, headers) },
    feed: {
      subscribe: (onEvent) => {
        listeners.add(onEvent);
        const thought = demoThought(hashQuery().get('demo'));
        if (thought) queueMicrotask(() => listeners.has(onEvent) && onEvent(thought));
        const offTable = onTableChange((game) => onEvent({ event: TABLE_EVENT, id: null, data: JSON.stringify({ cause: 'timeout', game }) }));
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
      state: async () => ({ agentd: fakeHistory(3.4, 168), avatar: fakeHistory(21.6, 1210), voice: fakeHistory(1.2, 1460), voiceText: fakeHistory(0.3, 152) }),
      restart: done,
      usage: async () => fakeUsage(),
    },
    settings: {
      // The demo copy of the native schema; `plugins=` turns plug-ins on.
      schema: async () => Object.values((await demoNative()).rows),
      read: async () => {
        const asked = pageAsks('settings', 'state') ?? pageAsks('features', 'state');
        if (asked === 'loading') return new Promise<never>(() => {});
        if (asked === 'error') throw Object.assign(new Error('config_unreadable'), { code: 'config_unreadable' });
        return { saved: { ...(await demoNative()).saved, ...plugins, ...demoPlugins(hashQuery().get('plugins')), ...saved }, statuses: {}, statusActions: {} };
      },
      save: async (changes) => {
        const now: Record<string, SettingValue> = { ...(await demoNative()).saved, ...saved };
        const byKey = (v: Record<string, SettingValue>) => Object.fromEntries(SETTINGS.filter((s) => s.id in v).map((s) => [s.key, v[s.id]!]));
        const old = byKey(now);
        const next = withQuality(old, byKey(changes));
        const values = Object.fromEntries(SETTINGS.filter((s) => s.id in changes || next[s.key] !== old[s.key]).map((s) => [s.id, next[s.key]!]));
        Object.assign(saved, changes, values);
        // 跟随系统 reads the browser's languages.
        const lng = changes.uiLang === 'system' ? systemLanguage(navigator.languages) : changes.uiLang;
        if (isUiLanguage(lng)) void i18next.changeLanguage(lng);
        return { restart: 'none', values, notApplied: [] };
      },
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
      speakers: async () => [
        { id: 'BuiltInSpeakerDevice', name: 'MacBook Pro 扬声器', isDefault: true },
        { id: 'AirPodsPro-output', name: 'AirPods Pro', isDefault: false },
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
    components: {
      list: async () => componentsInUse(),
      // The download stays where it began: no preview shows its end.
      install: async (id) => {
        installs[id] = { id, version: offerOf(componentsBody(), id)?.version ?? '', op: 'install', state: 'downloading', fraction: 0, reason: null };
        publish();
        return null;
      },
      cancel: async (id) => {
        delete installs[id];
        publish();
        return true;
      },
      remove: async () => false,
    },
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
    onboarding: { finish: async () => null },
    guide: createFakeGuide(hashQuery),
    avatar: {
      details: async () => fakeDetails(),
      setVisible: async (v) => {
        hidden = !v;
        publish();
      },
      setScale: async (s) => void (avatar.scale = s),
      keepClearOfMain: async () => {},
      stopSpeech: async () => void (avatar.speaking = false),
      actions: async () => [...MOTIONS, ...imports.actions()].map((a) => ({ ...a, enabled: motionSwitches[character]?.[a.id] ?? a.enabled })),
      playAction: done, stopAction: done, controlAction: done, onActionProgress: () => none, ...fakeMotion(() => character),
      setActionSwitches: async (c, changes) => {
        mine(c);
        const switches = motionSwitches[c] = { ...motionSwitches[c], ...changes };
        return { switches, adjusted: [] };
      },
      setAppearance: async (id) => {
        avatar.appearance = id;
        publish();
      },
      setLayers: async (c, { hide, show }) => {
        mine(c);
        hiddenLayers[c] = [...new Set([...(hiddenLayers[c] ?? []).filter((id) => !show.includes(id)), ...hide])];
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
        onPosition: () => none, facial: async () => false, playGenerated: async () => false, control: done },
      onStats: (cb) => {
        // `stats=none`: the renderer has sent nothing yet.
        if (hashQuery().get('stats') === 'none') return none;
        // `gpu=background|settings`: the renderer reports high GPU load; `gpums=<ms>`: its GPU time per frame.
        const gpuMs = Number(hashQuery().get('gpums'));
        let live = true;
        queueMicrotask(() => FAKE_STATS.forEach((s) => live && cb({ ...s, gpuLoad: avatar.gpu_load, ...(gpuMs > 0 ? { gpuMs } : {}) })));
        return () => void (live = false);
      },
    },
    character: {
      list: async () => pageAsks('character', 'state') === 'loading' ? new Promise<never>(() => {}) : [...CHARACTERS.filter((c) => !removed.has(c.id)).map((c) => ({
        ...c, version: FAKE_VERSIONS[c.id], bytes: FAKE_BYTES[c.id], ...PACKAGE_FACTS[c.id], gender: GENDERS[c.id], active: c.id === character, voice: !NO_VOICE.has(c.id), stage: c.id === 'si',
        ...art(c.id, 'head'), ...art(c.id, 'portrait'),
        appearances: [...(CHARACTER_LOOKS[c.id] ?? []).map((l) => ({ ...l, ...(l.kind === 'imported' ? { warnings: [] } : {}), ...thumb(c.id, l.id) })), ...outfit.looks(c.id)],
        ...(c.id === character && outfit.missing.size > 0 ? { missingOutfits: [...outfit.missing.values()] } : {}),
        ...(c.id === character ? { layers: CHARACTER_LAYERS.map((l) => ({ ...l, visible: !(hiddenLayers[c.id] ?? []).includes(l.id) })) } : {}),
        ...(hashQuery().get('pkg') === 'unloadable' ? UNLOADABLE[c.id as keyof typeof UNLOADABLE] : {}),
      })), ...(hashQuery().get('pkg') === 'damaged' ? [{ ...DAMAGED }] : []), ...importing.roster(character).filter((c) => !removed.has(c.id))],
      onLooks: () => none,
      switchTo: async (id) => {
        if (id === SWITCH_REJECT.id) return { ok: false, stage: SWITCH_REJECT.stage, reason: SWITCH_REJECT.reason };
        character = id;
        avatar.character = id;
        imports.switched(id);
        publish();
        return { ok: true };
      },
      ...importing.ops,
      removePackage: async (id) => {
        if (typeof id !== 'string') return { ok: true, cleanups: [] };
        removed.add(id);
        if (id === character) {
          character = avatar.character = CHARACTERS.find((c) => !removed.has(c.id))?.id ?? '';
          publish();
        }
        return { ok: true };
      },
      lastChange: async () => null,
      undo: async () => ({ ok: false, reason: 'nothing_to_undo' }),
      exportContents: async (id) => {
        const moves = id !== character ? [] : [...EXPORT_SAMPLE, ...imports.actions().map((a) => ({ kind: a.id.startsWith('mmd_') ? 'dance' as const : 'motion' as const, id: a.id, name: a.label }))];
        const looks = [...CHARACTER_LOOKS[id] ?? [], ...outfit.looks(id)].filter((l) => l.kind === 'imported').map((l) => ({ kind: 'outfit' as const, id: l.id, name: l.name }));
        return { ok: true, items: [...looks, ...moves], voice: true };
      },
      exportPackage: async (id) => ({ ok: true, file: `/Users/demo/Downloads/${id}-${FAKE_VERSIONS[id] ?? ''}.acchar` }),
      ...imports.motions,
      ...outfit.ops,
      importOutfit: () => imports.progressed('outfit', 'SummerMod', 400, outfit.ops.importOutfit).catch(busyFailure),
      getPlaylist: async (c) => (mine(c), { ...playlist, items: [...playlist.items] }),
      setPlaylist: async (c, p) => (mine(c), (playlist = { ...p, items: [...p.items] }), { ok: true }),
      expressions: async () => fakeExpressions(),
    },
    motion: {
      tryGenerate: async (prompt) => {
        if ([...prompt].length > MOTION_PROMPT_MAX) return { ok: false, reason: 'invalid' };
        if (!still) await new Promise((r) => setTimeout(r, 1000));
        tries += 1;
        return { ok: true, id: `gm-${tries.toString(16).padStart(16, '0')}`, seconds: 4 };
      },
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
      pickFile: async (o) => (o.purpose === 'plugin_package' ? { handle: 'demo-plugin', displayName: 'polite-rewrite.acplugin', size: 24_576 }
        : o.purpose === 'voice_model' ? { handle: 'demo-model', displayName: 'breeze-Q4_K_M.gguf', size: 1_073_741_824 } : null),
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
    camera: fakeCamera(),
    resize: fakeResize(),
    grant: fakeGrant,
    cards: fakeCards,
    photo: { onState: (cb) => (cb(PHOTO_DEMO), none), capture: async () => ({ file: `Agentic Complex-${character}-20261116-120000.png` }), copy: done, reveal: done, close: done },
    annotate: fakeAnnotate,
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
      onCards: (cb) => {
        let live = true;
        queueMicrotask(() => live && cb({ now: NOW, cards: [] }));
        return () => void (live = false);
      },
      decide: done,
      collapse: done,
    },
    desktop: {
      ...desktop.desktop,
      // The host starts the live screen, as native's 'collaborate', on the saved scope.
      action: async (name, arg) => {
        if (name === 'collaborate' && arg === 'stop') await request('POST', '/live/stop');
        else if (name === 'collaborate') await request('POST', '/live/start', { scope: 'display' });
        return desktop.desktop.action(name, arg);
      },
    },
  }, opts.surface);
}
