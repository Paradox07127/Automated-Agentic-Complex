import { FAKE_REPORTS } from './reports';
import type {
  Capabilities,
  ComputerUseState,
  AgenticComplexBridge,
  GlassRect,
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
import type { WatchState, WatchWindow } from '../../../../protocol/ui-bridge/desktop.mts';
import { withQuality } from '../../../../protocol/settings/quality.mts';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { danceProgress, fakeAnnotate, fakeCamera, fakeCards, fakeDance, fakeDownloads, fakeGrant, fakePhoto, fakeWater } from './overlays';
import { mockRoutes } from '../../mock';
import { demoState } from '../../mock/overview';
import { MOTIONS } from '../../mock/character';
import { CHARACTER_LOOKS, CHARACTERS, GENDERS, NO_VOICE, NOW, PACKAGE_FACTS, RENDER_STATS, SWITCH_REJECT } from '../../mock/fixtures';
import { CAPABILITIES } from '../../mock/diag';
import { packUpdateRoutes } from '../../mock/packUpdate';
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
import { fakeDances } from './dances';
import { fakeImports } from './imports';
import { fakeLogs } from './logs';
import { fakeHistory, fakeUsage } from './processHistory';
import { fakeMotion, guardCharacter } from './motion';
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

/** The shell's capability bits for a surface; the fake host always has an avatar; like a macOS or
 *  `--config` launch it keeps no desktop shortcut. */
function nativeCapabilities(surface: Surface): Capabilities {
  const bits = SURFACE_CAPABILITIES[surface];
  return { ...Object.fromEntries(Object.entries(bits).map(([key, bit]) => [key, typeof bit === 'string' || bit === true])), desktopShortcut: false } as unknown as Capabilities;
}

const FAKE_HOOK_INSTALLER = "'/path/to/runtime/python/bin/python3' '/path/to/agentd/tools/install_hooks.py' --hook-script '/path/to/support/bin/agentic-complex-hook' --url http://127.0.0.1:8765 --token-file '/path/to/state/hook.token'";
const FAKE_HOOK_INSTALL_STEPS = [
  { label: '预览将修改的项', command: `${FAKE_HOOK_INSTALLER} --dry-run` },
  { label: '确认并执行安装', command: FAKE_HOOK_INSTALLER },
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

/** `update=found|downloading|ready` in the page address: what 关于 offers. */
function fakeUpdate(): RuntimeSnapshot['update'] {
  const state = hashQuery().get('update');
  return state === 'found' || state === 'downloading' || state === 'ready' ? { version: '0.3.0', state, fraction: state === 'downloading' ? 0.42 : 0, bytes: 180 * 1024 ** 2 } : null;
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
    processes: { ...processes, helper: { state: 'running', pid: 4244, backoff: null, reason: null, code: null, detail: null } },
    character: { current: character, shown: character, switching: false, gender: GENDERS[character] ?? null },
    visibility: { hidden },
    avatar: { ...avatar },
    tts: { state: 'off', reason: 'not_configured', muted: false },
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

const DEMO_STICKER = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><circle cx="48" cy="52" r="34" fill="#ffe600" stroke="#1c1c1c" stroke-width="4"/><circle cx="36" cy="46" r="4" fill="#1c1c1c"/><circle cx="60" cy="46" r="4" fill="#1c1c1c"/><path d="M36 60q12 10 24 0" fill="none" stroke="#1c1c1c" stroke-width="4" stroke-linecap="round"/></svg>')}`;
const FAKE_VERSIONS: Readonly<Record<string, string>> = { si: '1.2.105', voice_a: '1.0.3', cedar: '1.1.0' };
const FAKE_BYTES: Readonly<Record<string, number>> = { si: 431030272, voice_a: 289406976, cedar: 153092096 };
/** `pkg=damaged` in the page address: the library also holds a package that cannot be read. */
const DAMAGED = { id: 'unnamed', name: '未命名角色包', en: 'UNKNOWN', damaged: true, appearances: [], active: false, voice: false };
/** `pkg=outdated` in the page address: two packages of another version of the app, the second made from the user's model. */
const OUTDATED = (['import', 'rebuild'] as const).map((outdated) => ({ ...DAMAGED, id: `old_${outdated}`, name: '旧版角色包', outdated }));
/** `pkg=unloadable` in the page address: the renderer did not load 祀's package. */
const UNLOADABLE = { si: { loadFailure: { code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in characters\\si' } } } as const;
/** A preview built with `VITE_AC_ART=1` serves the demo roster's art under `characters/<id>/`; without it there is none to ask for. */
const DEMO_ART = import.meta.env.VITE_AC_ART === '1';
const art = (id: string, file: string, ext = 'png') => (DEMO_ART ? { [file]: `characters/${id}/${file}.${ext}` } : {});
const thumb = (id: string, look: string) => (DEMO_ART ? { thumb: `characters/${id}/looks/${look}.png` } : {});

export { guideDemo } from './guideDemo';

const WATCH_WINDOWS: WatchWindow[] = [
  { window_id: 11, pid: 110, app: 'IINA', bundle_id: 'com.colliderli.iina', title: '星际穿越.mkv' },
  { window_id: 12, pid: 120, app: 'VLC', bundle_id: 'org.videolan.vlc', title: `${'Season 01 Episode 12 - The Longest Title of the Whole Collection '.repeat(3)}[2160p].mkv` },
  { window_id: 13, pid: 130, app: 'Endfield', bundle_id: 'com.hypergryph.endfield', title: null },
];

const EXPORT_SAMPLE: ExportItem[] = [
  { kind: 'motion', id: 'generated_wave', name: '挥手致意' }, { kind: 'motion', id: 'bvh_bow', name: '鞠躬' }, { kind: 'music', id: 'bvh_bow', name: '鞠躬' },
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
  const liveState = () => ({ on: liveOn, wanted: liveOn, reason: liveOn ? null : 'no_session', ended: null, frame_side: 1280, receiving: false, phase: liveOn ? 'waiting' : 'idle', pending: 0 });
  const liveRoutes: MockRoute[] = [
    { method: 'GET', path: '/live/key', handler: () => ({ status: 200, body: { has_key: liveKey, shared: false, payer: liveKey ? 'key' : null, model: liveKey ? 'gpt-6.1-terra' : null } }) },
    { method: 'GET', path: '/live/models', handler: () => ({ status: 200, body: { accounts: [{ account: 'claude', models: [], error: 'auth_required' }, { account: 'chatgpt', models: [], error: 'runtime_unavailable' }, { account: 'key', models: [{ id: 'key/gpt-6.1-terra', name: 'GPT-6.1 Terra', efforts: ['none'] }, { id: 'key/gpt-6-luna', name: 'GPT-6 Luna', efforts: ['none'] }], error: null }] } }) },
    { method: 'POST', path: '/live/key', handler: ({ body }) => {
      liveKey = typeof (body as { api_key?: string })?.api_key === 'string';
      return { status: 200, body: { has_key: liveKey, shared: false, payer: liveKey ? 'key' : null, model: liveKey ? 'gpt-6.1-terra' : null } };
    } },
    { method: 'GET', path: '/live/state', handler: () => ({ status: 200, body: liveState() }) },
    { method: 'POST', path: '/live/test', handler: () => ({ status: 200, body: { ok: liveKey } }) },
    { method: 'POST', path: '/live/start', handler: () => {
      liveOn = true;
      return { status: 200, body: liveState() };
    } },
    { method: 'POST', path: '/live/stop', handler: () => {
      const stopped = liveOn;
      liveOn = false;
      return { status: 200, body: { stopped } };
    } },
  ];
  // `watch=on|paused|long|words|black|no_model|no_permission|no_picture`: 一起看 goes on, `long` with the window of the longest title, the last five without her seeing its pictures.
  const asked = hashQuery().get('watch');
  let watch: WatchState = asked === null ? { watch: null, ended: null }
    : { watch: { id: 'demo', window: WATCH_WINDOWS[asked === 'long' ? 1 : 0]!, paused: asked === 'paused', sees: asked === 'words' || asked === 'black' || asked === 'no_model' || asked === 'no_permission' || asked === 'no_picture' ? asked : 'pictures' }, ended: null };
  const watching = (next: WatchState) => {
    watch = next;
    desktop.publish();
    return { status: 200, body: watch };
  };
  const watchRoutes: MockRoute[] = [
    { method: 'GET', path: '/watch/state', handler: () => ({ status: 200, body: watch }) },
    { method: 'POST', path: '/watch/start', handler: ({ body }) => watching({ watch: { id: 'demo', window: (body as { window: WatchWindow }).window, paused: false, sees: null }, ended: null }) },
    { method: 'POST', path: '/watch/stop', handler: () => watching({ watch: null, ended: 'user' }) },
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
  const avatar: RuntimeSnapshot['avatar'] = { character: 'voice_a', appearance: 'default', scale: 1, speaking: false, gpu_load: null, ground: { at: 0, min: -290, max: 290 } };
  const gpu = hashQuery().get('gpu');
  if (gpu === 'background' || gpu === 'settings') avatar.gpu_load = gpu;
  // `demo=computer-use`: a session acting with two scopes.
  const computerUse: ComputerUseState = hashQuery().get('demo') === 'computer-use' ? { granted: ['observation', 'control'], active: true } : { granted: ['observation'], active: false };
  const running = { state: 'running' as const, backoff: null, reason: null, code: null, detail: null };
  // `agentd=failed`: the shell could not bring agentd back.
  const agentd = hashQuery().get('agentd') === 'failed' ? { ...running, state: 'failed' as const, pid: null, code: 'crash_loop' } : { ...running, pid: 4242 };
  const processes = { agentd, avatar: { ...running, pid: 4343 } };
  const desktop = createFakeDesktop(hashQuery, () => runtimeNow(), () => [...CHARACTERS, ...importing.roster(character)].filter((c) => !removed.has(c.id)), () => watch);
  let character = CHARACTERS.find((c) => c.active)!.id;
  const removed = new Set<string>();
  const mine = guardCharacter(() => character);
  const imports = fakeImports(() => character);
  const outfit = fakeOutfit(() => character, avatar, hashQuery().get('outfit') === 'waiting');
  const motionSwitches: Record<string, Record<string, boolean>> = {};
  const switchRoute: MockRoute = { method: 'GET', path: '/behavior/motion_edits', handler: () => ({ status: 200, body: { character_id: character, switches: motionSwitches[character] ?? {}, adjusted: [], links: {}, chain_links: {}, durations: {},
    motion_overrides: { pools: {}, blend_in: {} }, clips: Object.fromEntries(MOTIONS.map((a) => [a.id, a.clips ?? []])), titles: {} } }) };
  const stateRoute: MockRoute = { method: 'GET', path: '/state', handler: () => ({ status: 200, body: { ...demoState(hashQuery().get('demo')), character } }) };
  const importing = fakeCharacterImport(imports, outfit, still, hashQuery);
  const userStickers: Record<string, Array<{ name: string; means: string; source: 'user'; fan: false; src: string }>> = {};
  const demoStickers = [
    { name: 'wave', means: '打招呼、不客气', source: 'package' as const, fan: false },
    { name: 'shy', means: '有点害羞', source: 'package' as const, fan: true },
  ];
  let nextSticker = 1;
  const stickerRoutes: MockRoute[] = [
    { method: 'GET', path: '/characters/:character_id/stickers', handler: ({ params }) => ({
      status: 200,
      body: {
        stickers: [
          ...(hashQuery().get('demo') === 'sticker' ? demoStickers : []),
          ...(userStickers[params.character_id ?? ''] ?? []).map(({ src: _src, ...rest }) => rest),
        ],
      },
    }) },
    { method: 'POST', path: '/characters/:character_id/stickers', handler: ({ params, body }) => {
      const cid = params.character_id ?? '';
      const means = String((body as { means?: unknown })?.means ?? '').trim();
      const imageBase64 = String((body as { image_base64?: unknown })?.image_base64 ?? '');
      const row = { name: `u_${String(nextSticker++).padStart(8, '0')}`, means, source: 'user' as const, fan: false as const };
      userStickers[cid] = [...(userStickers[cid] ?? []), { ...row, src: `data:image/webp;base64,${imageBase64}` }];
      listeners.forEach((l) => l({ event: 'character_stickers', id: null, data: JSON.stringify({ character_id: cid }) }));
      return { status: 201, body: { sticker: row } };
    } },
    { method: 'PATCH', path: '/characters/:character_id/stickers/:sticker_id', handler: ({ params, body }) => {
      const cid = params.character_id ?? '', sid = params.sticker_id ?? '';
      const means = String((body as { means?: unknown })?.means ?? '').trim();
      const list = userStickers[cid] ?? [];
      const row = list.find((s) => s.name === sid);
      if (!row) return { status: 404, body: { error: 'unknown_sticker' } };
      row.means = means;
      const { src: _src, ...rest } = row;
      return { status: 200, body: { sticker: rest } };
    } },
    { method: 'DELETE', path: '/characters/:character_id/stickers/:sticker_id', handler: ({ params }) => {
      const cid = params.character_id ?? '', sid = params.sticker_id ?? '';
      const list = userStickers[cid] ?? [];
      const next = list.filter((s) => s.name !== sid);
      if (next.length === list.length) return { status: 404, body: { error: 'unknown_sticker' } };
      userStickers[cid] = next;
      listeners.forEach((l) => l({ event: 'character_stickers', id: null, data: JSON.stringify({ character_id: cid }) }));
      return { status: 200, body: { deleted: true } };
    } },
  ];
  const request = createDispatcher([...mockRoutes, stateRoute, ...chat, ...releaseMailRoutes(), ...voiceRoutes(), capabilities, ...pluginRoutes, ...liveRoutes, ...watchRoutes, ...inboxRoutes((inbox) => listeners.forEach((l) => l({ event: 'inbox', id: null, data: JSON.stringify(inbox) }))), switchRoute, ...stickerRoutes, ...packUpdateRoutes(character, hashQuery().get('pack')), ...importing.routes, ...(opts.routes ?? [])]);
  // The characters whose weapon `avatar.setWeapon` hid.
  const weaponHidden = new Set<string>();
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
        version: FAKE_RUNNING.version, build: FAKE_RUNNING.build, buildGit: 'fake', os: 'macOS 26.1.0',
        hookInstallSteps: FAKE_HOOK_INSTALL_STEPS.map((s) => ({ ...s })),
      }),
      action: done,
      look: async () => ({ line_id: 'fake-look', title: 'TextEdit' }),
      lookTarget: async () => ({ window_id: 7, pid: 70, app: 'TextEdit', bundle_id: 'com.apple.TextEdit', title: 'notes.txt' }),
      watchWindows: async () => WATCH_WINDOWS,
      openQuickInput: done,
      errorReports: async () => ({ available: true, due: hashQuery().get('demo') === 'reports', sent: FAKE_REPORTS }),
      errorReportsTold: done,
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
        // An e2e test sends her lines with it.
        const pushed = (e: Event) => onEvent((e as CustomEvent<StreamEvent>).detail);
        window.addEventListener('agentic-complex-fake-event', pushed);
        return () => {
          listeners.delete(onEvent);
          window.removeEventListener('agentic-complex-fake-event', pushed);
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
      saveOwnAvatar: async () => {
        saved.userAvatar = `own-${Date.now()}`;
        return { restart: 'none', values: { userAvatar: saved.userAvatar }, notApplied: [] };
      },
      previewDestructive: async () => ({
        total: 188,
        counts: { task_understanding: 12, typed_values: 0, episodes: 71, facts: 9 },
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
        installs[id] = { id, version: offerOf(componentsBody(), id)?.version ?? '', state: 'downloading', fraction: 0, bytes: null, reason: null };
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
      details: async () => ({ suspended: null }),
      setVisible: async (v) => {
        hidden = !v;
        publish();
        desktop.publish();
      },
      setScale: async (s) => void (avatar.scale = s),
      setGround: async (at) => {
        avatar.ground = { ...avatar.ground!, at };
        publish();
      },
      keepClearOfMain: async () => {},
      stopSpeech: async () => void (avatar.speaking = false),
      actions: async () => [...MOTIONS, ...imports.actions()].map((a) => ({ ...a, enabled: motionSwitches[character]?.[a.id] ?? a.enabled })),
      playAction: done, stopAction: done, controlAction: done, onActionProgress: danceProgress, ...fakeMotion(() => character),
      setActionSwitches: async (c, changes) => {
        mine(c);
        const switches = motionSwitches[c] = { ...motionSwitches[c], ...changes };
        return { switches, adjusted: [] };
      },
      setAppearance: async (id) => {
        avatar.appearance = id;
        publish();
      },
      setWeapon: async (c, shown) => {
        mine(c);
        weaponHidden[shown ? 'delete' : 'add'](c);
      },
      putOn: done,
      // A browser has no live preview: the stage keeps its art.
      preview: { show: async () => false, hide: done, sequence: async () => false, onProgress: () => none, view: done, look: done,
        onPosition: () => none, facial: async () => false, playGenerated: async () => false, control: done },
      onStats: (cb) => {
        // `stats=none`: the renderer has sent nothing yet.
        if (hashQuery().get('stats') === 'none') return none;
        let live = true;
        queueMicrotask(() => RENDER_STATS.forEach((s) => live && cb(s)));
        return () => void (live = false);
      },
    },
    character: {
      list: async () => pageAsks('character', 'state') === 'loading' ? new Promise<never>(() => {}) : [...CHARACTERS.filter((c) => !removed.has(c.id)).map((c) => ({
        ...c, version: FAKE_VERSIONS[c.id], bytes: FAKE_BYTES[c.id], ...PACKAGE_FACTS[c.id], gender: GENDERS[c.id], active: c.id === character, voice: !NO_VOICE.has(c.id),
        ...art(c.id, 'head'), ...art(c.id, 'portrait'), ...art(c.id, 'card', 'webp'),
        ...((hashQuery().get('demo') === 'sticker' || (userStickers[c.id]?.length ?? 0) > 0)
          ? {
              stickers: {
                ...(hashQuery().get('demo') === 'sticker' && c.id === 'si'
                  ? {
                      wave: { src: DEMO_STICKER, fan: false },
                      shy: { src: DEMO_STICKER, fan: true },
                    }
                  : {}),
                ...Object.fromEntries((userStickers[c.id] ?? []).map((s) => [s.name, { src: s.src, fan: false }])),
              },
            }
          : {}),
        appearances: [...(CHARACTER_LOOKS[c.id] ?? []).map((l) => ({ ...l, ...(l.kind === 'imported' ? { warnings: [] } : {}), ...thumb(c.id, l.id) })), ...outfit.looks(c.id)],
        ...(c.id === character && outfit.missing.size > 0 ? { missingOutfits: [...outfit.missing.values()] } : {}),
        ...(c.id === character && hashQuery().get('pack') === 'updated' ? { lostLook: 'summer' } : {}),
        ...(c.id === character && !outfit.models.some((m) => m.id === avatar.appearance) ? { weaponShown: !weaponHidden.has(c.id) } : {}),
        ...(hashQuery().get('pkg') === 'unloadable' ? UNLOADABLE[c.id as keyof typeof UNLOADABLE] : {}),
      })), ...(hashQuery().get('pkg') === 'damaged' ? [{ ...DAMAGED }] : hashQuery().get('pkg') === 'outdated' ? OUTDATED : []), ...importing.roster(character).filter((c) => !removed.has(c.id))],
      onLooks: () => none,
      switchTo: async (id) => {
        if (id === SWITCH_REJECT.id) return { ok: false, stage: SWITCH_REJECT.stage, reason: SWITCH_REJECT.reason };
        character = id;
        avatar.character = id;
        publish();
        desktop.publish();
        return { ok: true };
      },
      prepare: async () => null,
      ...importing.ops,
      removePackage: async (id) => {
        removed.add(id);
        if (id === character) {
          character = avatar.character = CHARACTERS.find((c) => !removed.has(c.id))?.id ?? '';
          publish();
        }
        desktop.publish();
        return { ok: true };
      },
      lastChange: async () => hashQuery().has('pack') ? { id: 'fake', until: Date.now() / 1000 + 6 * 86400, bytes: 327_922_008, characters: [{ id: 'si', name: '祀', kind: 'updated', version: '1.2.104' }] } : null,
      undo: async () => ({ ok: false, reason: 'nothing_to_undo' }),
      exportContents: async (id) => {
        const moves = id !== character ? [] : [...EXPORT_SAMPLE, ...imports.actions().map((a) => ({ kind: 'motion' as const, id: a.id, name: a.label }))];
        const looks = [...CHARACTER_LOOKS[id] ?? [], ...outfit.looks(id)].filter((l) => l.kind === 'imported').map((l) => ({ kind: 'outfit' as const, id: l.id, name: l.name }));
        return { ok: true, items: [...looks, ...moves] };
      },
      exportPackage: async (id) => ({ ok: true, file: `/Users/demo/Downloads/${id}-${FAKE_VERSIONS[id] ?? ''}.acchar` }),
      ...imports.motions,
      ...outfit.ops,
      expressions: async () => fakeExpressions(),
    },
    motion: {
      tryGenerate: async (prompt) => {
        if ([...prompt].length > MOTION_PROMPT_MAX) return { ok: false, reason: 'invalid' };
        if (!still) await new Promise((r) => setTimeout(r, 1000));
        tries += 1;
        return { ok: true, id: `gm-${tries.toString(16).padStart(16, '0')}`, seconds: 4, odd: false };
      },
    },
    mocap: {
      captureVideo: async (options) => {
        if (!options.handle) return { ok: false, reason: 'invalid_handle' };
        if (!still) await new Promise((r) => setTimeout(r, 800));
        tries += 1;
        return {
          ok: true,
          id: `gm-${tries.toString(16).padStart(16, '0')}`,
          seconds: 2.5,
        };
      },
      listSources: async () => [
        { id: 'screen:1:0', name: '主屏幕', kind: 'screen', thumbnailDataUrl: '' },
        { id: 'window:2:0', name: '浏览器视频窗口', kind: 'window', thumbnailDataUrl: '' },
      ],
      pushFrame: async (options) => ({
        ok: true,
        streamId: options.streamId,
        picture: { jpeg: '', joints: [] },
        dt: .04,
        latencyMs: 42,
        detected: true,
        legs: true,
        detectedFace: true,
        faceControls: 18,
        delivered: true,
      }),
      startLive: async (options) => ({ ok: true, streamId: options.streamId }),
      stopLive: async (options) => ({ ok: true, streamId: options.streamId }),
    },
    mmd: imports.mmd,
    dances: fakeDances(),
    files: {
      pickFile: async (o) => (o.purpose === 'plugin_package' ? { handle: 'demo-plugin', displayName: 'polite-rewrite.acplugin', size: 24_576 }
        : o.purpose === 'voice_model' ? { handle: 'demo-model', displayName: 'breeze-Q4_K_M.gguf', size: 1_073_741_824 } : null),
      pickFolder: async () => null,
      saveAgentdExport: async () => false,
    },
    open: { url: done, artifact: async () => 'opened', revealInFinder: done, jumpToSession: done, runInTerminal: done },
    clipboard: { writeText: done },
    logs: fakeLogs(still),
    computerUse: {
      state: async () => ({ ...computerUse, granted: [...computerUse.granted] }),
      stop: async () => void (computerUse.active = false),
      onState: () => none,
    },
    camera: fakeCamera(),
    grant: fakeGrant,
    cards: fakeCards,
    dance: fakeDance,
    downloads: fakeDownloads,
    visitor: { onState: (cb) => (cb({ who: Number(hashQuery().get('who') ?? 1), side: 'right' }), none), gone: done },
    photo: fakePhoto(character),
    water: fakeWater(),
    annotate: fakeAnnotate,
    window: {
      setInteractiveRegions: (r, glass) => sent('window.setInteractiveRegions', r, glass),
      setBlur: (b) => sent('window.setBlur', b),
      setContentSize: (s) => sent('window.setContentSize', s),
      takeKey: () => {},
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
        if (name === 'hide' || name === 'show') {
          hidden = name === 'hide';
          publish();
          desktop.publish();
          return;
        }
        if (name === 'collaborate' && arg === 'stop') await request('POST', '/live/stop');
        else if (name === 'collaborate') await request('POST', '/live/start', { scope: 'display' });
        return desktop.desktop.action(name, arg);
      },
    },
  }, opts.surface);
}
