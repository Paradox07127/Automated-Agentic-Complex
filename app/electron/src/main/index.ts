// Electron main process: serves web/dist (from the repo with `--dev-web-server`, the vite dev server's pages) at
// agentic-complex-ui://app/, opens the main window, keeps a tray icon.
import {
  app, BrowserWindow, clipboard, crashReporter, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, systemPreferences, net, Notification, powerMonitor, protocol, screen,
  session, shell, Tray, webContents,
  type NativeImage, type Rectangle, type WebContents,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import routes from '../../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { appearanceOf, applyAppearance, glassSupported, mainWindowGround } from '../common/appearance.ts';
import { type ChildState, firstVoiceLaunch } from '../common/agentd.ts';
import { boot, BridgeFailure, handle, type Handler, type Reply, type Surface } from '../common/bridge.ts';
import { BRIDGE_BOOT, BRIDGE_INVOKE, FILES_ADOPT, FILES_PASTE, FILES_RELEASE, LANGUAGE_CHANNEL } from '../common/channels.ts';
import { i18n, setCharacterGender } from '../common/i18n.ts';
import { type ActionPlayed, type Box, boxContains, type UserFps } from '../common/c3.ts';
import { DesktopPlay, dictation, mainDesktopAction } from '../common/desktop-action.ts';
import { avatarHovered } from '../common/desktop-hover.ts';
import { remindersRoute } from '../common/stack-cards.ts';
import type { KeepClearRect } from '../common/keepclear.ts';
import type { Point } from '../common/placement.ts';
import { rendererPreflight } from '../common/components.ts';
import {
  componentStoreDir, type Config, IDS, launchCharacter, startupCharacter, statusTitle,
} from '../common/config.ts';
import { SharedSource } from '../common/feed.ts';
import { Inbox, MENU_ROUTES, processStatus } from '../common/menus.ts';
import { hookCommand } from '../common/onboarding.ts';
import { configStore } from './config-store.ts';
import { PageSession } from '../common/page.ts';
import { windowPage } from './page-session.ts';
import { DEFAULT_PLUGINS, PLUGIN_IDS, shellPlan, type Subsystem } from '../common/plugins.ts';
import { allowsOCR, contextPolicy } from '../common/screen-context.ts';
import { DEV_WEB_FLAG, devWebServer } from '../common/dev-web.ts';
import { type LookWindow, PushToTalk, replyLocale, voiceFrontWindow } from '../common/push-to-talk.ts';
import { afterSeconds, sleep } from '../common/sleep.ts';
import { startInstalls } from '../common/start-installs.ts';
import { TurnMarks } from '../common/turn-marks.ts';
import { agentdTts, diagTts, diagVoicePids, RuntimeState, type ServiceView } from '../common/runtime.ts';
import { current, desktopBubble, desktopHotkeys, settingValues, stayInPlace } from '../common/settings.ts';
import { type CharacterHold, CharacterSwitch } from '../common/switch.ts';
import { ORIGIN, SCHEME } from '../common/ui.ts';
import { AgentdClient, FeedClient } from './agentd/client.ts';
import { agentdForwarding } from './agentd/forward.ts';
import { AgentStore } from './agentd/store.ts';
import { AgentdSupervisor } from './agentd/supervisor.ts';
import { annotationFeed } from './annotation-overlay.ts';
import { AxWatchMux } from './attention/ax-watch.ts';
import { BlacklistFile } from './attention/blacklist.ts';
import { shellAttention } from './attention/shell.ts';
import { shellRecorders, shellWatchers } from './attention/watchers.ts';
import { desktopPoses } from './camera/pose.ts';
import { shellCamera } from './camera/shell.ts';
import { looksCommands } from './commands/looks.ts';
import { CardTable, propsPackage } from './commands/table.ts';
import { composedConfig, type Composition, prepareComponents } from './components.ts';
import {
  configPathFromArgs, DEFAULT_AGENTD_STATE_DIR, DEFAULT_SUPPORT_DIR, loadConfig, quitAfterFromArgs, supportDirOf, unloadedConfig,
} from './config.ts';
import { agentdPost, lookReceipt, shellContext } from './context/shell.ts';
import { FrameHub, focusClear } from './stream/frames.ts';
import { HelperDisplays } from './stream/helper-displays.ts';
import { cursorScreen, displays, ScreenReader } from './stream/media.ts';
import { collaborationEntry, type Scope } from './stream/entry.ts';
import { CollaborationPanel } from './stream/panel.ts';
import { LiveStream } from './stream/live.ts';
import { MocapLive } from './stream/mocap.ts';
import { measurePage } from './stream/page-surface.ts';
import { shellControl } from './control/shell.ts';
import { HOST_KEYS, regExe, removeHostKeysSync, syncBrowserHost } from './browser-host.ts';
import { DesktopAssembly } from './desktop/assembly.ts';
import { type GroupPorts, PanelGroup } from './desktop/group.ts';
import { trayClick } from './desktop/tray.ts';
import { devReload } from './dev-reload.ts';
import { devWebResponse } from './dev-web.ts';
import { DropHandover, opsDance } from './handover/drop.ts';
import { dragRelease } from './handover/window.ts';
import { HotkeyRecorder } from './hotkeys/record.ts';
import { type ShellHotkeys, shellHotkeys, unregisteredHotkeys } from './hotkeys/shell.ts';
import { recordCrashes } from './crash.ts';
import { interactionShell } from './interaction/shell.ts';
import { appendLog, flushErrors, flushLogs, logPath, recordError } from './log.ts';
import { closesOnceGone, hideOnClose, keptBounds, mainWindowOpener, mainWindowSize, reloadOnceGone, startupWindow } from './main-window.ts';
import { appMenu, closeShortcut, pageShortcut } from './menus/app.ts';
import { SettingsChanges } from './menus/items.ts';
import { iconFile } from './menus/icon.ts';
import { shellMenus } from './menus/shell.ts';
import { trayContextMenu } from './menus/tray.ts';
import { SystemNotifier } from './notify/system.ts';
import { onboardingWindow } from './onboarding/window.ts';
import { adoptPasted, adoptPaths, dropOldPasted, filePage, SCOPE_FILE_TYPES } from './ops/adopt.ts';
import { bundleBuild } from './ops/app.ts';
import { resendOverrides } from './ops/avatar.ts';
import { catalogGender, characterArt, danceOn, dropMmdScans, endLiveFollows, importMotion, shellMmdSync, stopTools as stopCharacterTools } from './ops/character.ts';
import { generatedClipDir } from './ops/preview.ts';
import { reloadAvatar } from './ops/holding.ts';
import { watch } from './ops/events.ts';
import { markSeen, seenIn } from './ops/guide.ts';
import { type OpsContext, registry } from './ops/index.ts';
import { ObservationControl } from './ops/observation.ts';
import { helperStatus } from './ops/permissions.ts';
import { saveSettings } from './ops/settings.ts';
import { coalescedRestart, ProcessHistory } from './ops/supervisor.ts';
import { runAgentdTool, stopTools as stopRunningTools } from './ops/tools.ts';
import { HelperSupervisor } from './helper/supervisor.ts';
import { WorkspaceWatch } from './helper/workspace.ts';
import { Overlays } from './overlays.ts';
import {
  nodePorts, type PackagedLaunch, packagedConfigPath, packagedContents, preparePackaged, type PreparingView, webRoot,
} from './packaged.ts';
import { AvatarPlacer } from './placement/controller.ts';
import { lastCharacter, nextTraceEpoch, savedDevMode, savedDisplayKeys, saveUpdateTold, updateTold } from './placement/store.ts';
import {
  c3Dip, c3Space, c3Transport, captureBounds, grantPrompts, helperExecutable, hideFromDock, makeOverlay, osName, overlayOptions, playAlert, previewAddon, protectOverlays, pythonFlags, raiseOverlays, type Overlay,
  chromiumSwitches, fileFilter, filesOrFolderProperties, forgetLoginItem, helperYFor, insertPageChrome, menuBarKeys, onAccessibilityDisplayChange, openAtLogin,
  pageWindowOptions, picturesFolder, preparingWindowOptions, helperSharesDisplays, rendererExcludesCapture, setNotificationId, setTrayTitle, shellPlatform, singletonLockHeld, takesVoice, themedTrayIcon, trayImage,
  watchForeground,
} from './platform/index.ts';
import { browserHostPlaces } from './platform/browser.ts';
import { displayCache, DisplayKeys, placementScale } from './platform/screens.ts';
import { PreviewController, previewFailureRecord } from './preview/controller.ts';
import { loadMotionLibrary } from './preview/library.ts';
import { activeDevice, PipeTransport } from './preview/pipe.ts';
import { macTransport, type PreviewAddon, WindowPreview } from './preview/window.ts';
import { LookThumbs } from './renderer/look-thumbs.ts';
import { HostLink, hostPipePath, hostSocketPath, previewPipePath } from './renderer/link.ts';
import { AvatarLooks, linkSwitchPorts, rememberedLooks } from './renderer/looks.ts';
import { rendererReports } from './renderer/reports.ts';
import { sendLiveRender } from './renderer/saved.ts';
import { WeatherDriver } from './renderer/weather.ts';
import { lookArguments, RendererSupervisor } from './renderer/supervisor.ts';
import { activateRole, blockedStartupRole, type RoleRecovery } from './role-recovery.ts';
import { catalogPackage, UnloadablePackages } from './renderer/unloadable.ts';
import { diskFreeBytes, singleInstance } from './single-instance.ts';
import { TitleOverlay, titleNames, titleScreen } from './title/overlay.ts';
import { ServiceSupervisor } from './services/supervisor.ts';
import { uiServer, type UiServe } from './ui-scheme.ts';
import { githubManager, packedRelease, type UpdateChannel, Updater } from './updater.ts';
import { velopackStartup } from './velopack.ts';
import { installedWindowsLauncher, windowsDesktopShortcut } from './platform/windows-installation.ts';
import { portableWindowsCopy, registerNotifications } from './platform/windows-notifications.ts';
import { guardWebContents, type WebGuardPorts } from './web-guard.ts';
import { currentCharacterOf, handleNudge, handleSettingsChanged, pagesRoot } from './wiring.ts';
import { uiLanguage, type UiLanguage } from '../../../../protocol/i18n/language.mts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import { SERVICE_IDS, type ServiceId, UPDATE_MESSAGE } from '../../../../protocol/ui-bridge/shell.mts';

// Before any other startup code: a Velopack hook run (--veloapp-*) must exit without taking the lock, a window or a child.
// Auto-apply is disabled here so a second launch never spawns Update.exe/UpdateMac over a running instance; it runs below
// only after singleInstance() acquires the lock.
const windowsLauncher = installedWindowsLauncher();
let velopackFailure = await velopackStartup(undefined, windowsLauncher
  ? () => {
    forgetLoginItem(app, windowsLauncher);
    removeHostKeysSync(HOST_KEYS);
  }
  : undefined, false);

/** Put in by build.mjs: the checkout's commit, the release profile's UI art and game UI art directories relative to the
 *  checkout, and the GitHub repository whose releases update the app. */
declare const AAC_BUILD_GIT: string | undefined;
declare const AAC_UI_ART: string | undefined;
declare const AAC_GAME_UI: string | undefined;
declare const AAC_UPDATE_REPO: string | undefined;

// This file is bundled to app/electron/dist/main.mjs.
const WEB_DIST = resolve(import.meta.dirname, '../../../web/dist');
/** The web-ui component's ui/art (build_components.py `copy_ui_art`) from its source; null without one. */
const UI_ART = typeof AAC_UI_ART === 'string' && AAC_UI_ART !== '' ? resolve(import.meta.dirname, '../../..', AAC_UI_ART) : null;
/** The web-ui component's ui/game-ui (build_components.py `stage_ui`) from its source; null without one. */
const GAME_UI = typeof AAC_GAME_UI === 'string' && AAC_GAME_UI !== '' ? resolve(import.meta.dirname, '../../..', AAC_GAME_UI) : null;
const PRELOAD = join(import.meta.dirname, 'preload.cjs');
/** A new object each time: Electron keeps a window.open page's contents on the one it was given, and a second window built on
 *  the same object would take that page over. */
const pagePreferences = () => ({ preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false });
/** Without a composition lock there is no agentd component to take the launcher from. */
const LAUNCHER = resolve(import.meta.dirname, '../../Resources/agentd_launcher.py');
const APP_DIR = resolve(import.meta.dirname, '../..');

/** For the polls that only look at a few flags: the cached object itself, frozen (ConfigStore.peek). */
const peekObject = () => configStore.peek(configPath) ?? {};
const readObject = () => configStore.read(configPath) ?? {};
/** The settings as they resolve now; `packed` is the update channel this build was packed for. */
const settingsNow = (packed: UpdateChannel = 'stable') => current(settingValues(readObject()), null, shellPlatform(), {}, packed).values;

const RESOURCES = process.resourcesPath;
const CONTENTS = packagedContents(RESOURCES);
const PACKED = packedRelease(dirname(process.execPath));
/** 更新渠道 while none is saved. */
const PACKED_UPDATE_CHANNEL: UpdateChannel = PACKED?.channel.endsWith('-beta') ? 'beta' : 'stable';
const propsFile = () => (composition === null ? propsPackage(resolve(import.meta.dirname, '../../..'), process.env.AAC_PROPS) : composition.cardTable);
const after = (ms: number, fn: () => void) => afterSeconds(ms / 1000, fn);
/** Off with `--no-attention` (test and host runs): no window, input or screen of the user's is read, no hot key taken. */
const readsUser = !process.argv.includes('--no-attention');
const PYTHON_FLAGS = pythonFlags(CONTENTS !== null);
const DEV_WEB = devWebServer(process.argv, CONTENTS !== null);
const WEB_SRC = resolve(import.meta.dirname, '../../../web');

/** parent_watch.py: beside the packaged app's resources, else the repo's. */
const WATCHER = CONTENTS === null ? resolve(import.meta.dirname, '../../Resources/parent_watch.py') : join(RESOURCES, 'parent_watch.py');
const SUPPORT_BASE = dirname(DEFAULT_SUPPORT_DIR);
/** A `--config` run prepares nothing of the packaged app's and touches none of its files. */
const explicitConfig = process.argv.includes('--config');
/** The packaged launch failed: config.json is not loaded and the config error shows. */
let bootstrapError: unknown = null;
const configPath = (() => {
  if (!explicitConfig) {
    try {
      return packagedConfigPath(RESOURCES, SUPPORT_BASE) ?? configPathFromArgs(process.argv);
    } catch (e) {
      bootstrapError = e;
    }
  }
  return configPathFromArgs(process.argv);
})();
// A packaged config.json sits in its support dir, also before preparePackaged first writes it.
const supportDir = supportDirOf(configPath, explicitConfig ? DEFAULT_SUPPORT_DIR : dirname(configPath));
const companionLog = (line: string): void => appendLog(supportDir, 'companion', line);
const hostlinkLog = (line: string): void => appendLog(supportDir, 'hostlink', `HOSTLINK ${line}`);
const log = (line: string): void => appendLog(supportDir, 'web-main', line);
const CAPTURE_DIR = join(picturesFolder(app), 'Agentic Complex');
// Chromium's profile stays with the support dir, so a `--config` run touches nothing of the installed app.
app.setPath('userData', join(supportDir, 'electron'));
for (const name of chromiumSwitches()) app.commandLine.appendSwitch(name);
let started = () => {};
const shellStarted = new Promise<void>((resolve) => { started = resolve; });
// One instance per support dir, taken before the packaged launch writes anything; a later launch shows the main window.
if (!singleInstance({ requestLock: () => app.requestSingleInstanceLock(),
  on: (event, listener) => app.on(event as 'second-instance', listener),
  ready: shellStarted, showMain: () => mainOpener.open(true), appPath: app.getAppPath(),
  log: companionLog, freeBytes: () => diskFreeBytes(app.getPath('userData')),
  language: () => uiLanguage(readObject().ui_language, app.getPreferredSystemLanguages()),
  lockHeld: () => singletonLockHeld(app.getPath('userData')), alert: (title, detail) => dialog.showErrorBox(title, detail) })) process.exit(0);
recordCrashes(supportDir, app, crashReporter);
// Sole instance for this support dir: now safe to apply any downloaded update waiting for next launch.
if (velopackFailure === null && !explicitConfig) {
  velopackFailure = await velopackStartup(undefined, undefined, true);
}
companionLog(`STARTED pid=${process.pid} app=${app.getAppPath()} config=${configPath}`);
if (velopackFailure !== null) companionLog(`velopack startup failed: ${velopackFailure}`);
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
const gpuReported = new Promise<void>((resolve) => app.once('gpu-info-update', () => resolve()));
// The tray keeps the app running with no window open.
app.on('window-all-closed', () => {});

function preparingWindow(): PreparingView {
  let win: BrowserWindow | null = null;
  return {
    open() {
      win = new BrowserWindow({ width: 360, height: 96, frame: false, resizable: false, minimizable: false, maximizable: false,
        fullscreenable: false, title: 'Agentic Complex', ...preparingWindowOptions(), webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
      const html = `<!doctype html><meta charset="utf-8"><title>Agentic Complex</title>
<body style="font: 15px system-ui; margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center; color: #222; background: #fff">
<p>${i18n.t('appMain:preparing.line')}</p></body>`;
      // Rejected when the window closes before the page loads.
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
    },
    close() {
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
    },
  };
}

// The packaged launch prepares with the app ready, for its preparing window; everything below runs after it.
await app.whenReady();
const uiLanguageNow = (): UiLanguage => uiLanguage(readObject().ui_language, app.getPreferredSystemLanguages());
await i18n.changeLanguage(uiLanguageNow());
let packaged: PackagedLaunch | null = null;
if (!explicitConfig && bootstrapError === null) {
  try {
    packaged = await preparePackaged({ resources: RESOURCES, supportBase: SUPPORT_BASE, agentdStateDir: DEFAULT_AGENTD_STATE_DIR, platform: shellPlatform() },
      nodePorts, preparingWindow());
  } catch (e) {
    bootstrapError = e;
  }
  const setAside = packaged?.configSetAside ?? null;
  if (setAside !== null) {
    void dialog.showMessageBox({ type: 'warning', message: i18n.t('appMain:configReset.title'), detail: i18n.t('appMain:configReset.detail'),
      buttons: [i18n.t('appMain:dialog.ok'), i18n.t('appMain:configReset.show')], defaultId: 0, cancelId: 0, noLink: true })
      .then(({ response }) => { if (response === 1) shell.showItemInFolder(setAside); });
  }
}
let composition: Composition | null = packaged?.composition ?? null;
function recompose(c: Config): Config {
  if (packaged === null) return c;
  const platform = shellPlatform(), table = composition?.cardTable;
  try {
    composition = prepareComponents({ resources: RESOURCES, platform, store: componentStoreDir(c.agentdStateDir, platform), log: companionLog });
  } catch (e) {
    companionLog(`components not resolved again: ${errorText(e)}`);
    return c;
  }
  // The renderer has the card table it was launched with.
  if (composition.cardTable !== table) void renderer.restart();
  return composedConfig(c, composition);
}
const runtime = new RuntimeState();
let blockedStartup: string | null = null;
let startupCheck: Promise<string | null> = Promise.resolve(null);

const startupTool = (c: Config) => (args: string[]) =>
  runAgentdTool(c.python, PYTHON_FLAGS, c.agentdDir, 'character_tool.py', args, undefined, AbortSignal.timeout(20_000));

function childCharacter(c: Config): string {
  return blockedStartup === null ? launchCharacter(c, lastCharacter(c.supportDir)) : '';
}

const config = ((): Config => {
  try {
    if (bootstrapError !== null) throw bootstrapError;
    const loaded = loadConfig(configPath), selected = startupCharacter(loaded, lastCharacter(supportDir));
    if (loaded.damagedCharacters?.includes(selected)) blockedStartup = selected;
    startupCheck = blockedStartupRole(loaded, selected, startupTool(loaded), companionLog);
    return loaded;
  } catch (e) {
    companionLog(`ERROR config ${errorText(e)}`);
    runtime.set({ configError: errorText(e) });
    return unloadedConfig(supportDir);
  }
})();
/** Why config.json did not load: every part below is there, none starts, and the pages have none of them. */
const configError = runtime.snapshot().config_error;
let agentdState: ChildState = { kind: 'stopped' };
let helperState: ChildState = { kind: 'stopped' };
let rendererState: ChildState = (configError === null ? rendererPreflight(config) : null) ?? { kind: 'stopped' };
let launched = childCharacter(config);

const transport = c3Transport();
const runtimePath = join(config.agentdStateDir, 'ui-runtime.json');
const agentdClient = new AgentdClient(runtimePath);
const forwarding = agentdForwarding({
  epoch: Date.now(), post: agentdPost(agentdClient), log: hostlinkLog, agentdRunning: () => agentdState.kind === 'running',
});
const turnMarks = new TurnMarks(forwarding.mark);
const space = c3Space(screen), toDip = c3Dip(screen);
/** The pointer, in the placement space and in C3. */
const pointer = (): Point => {
  const p = screen.getCursorScreenPoint(), { x, y } = space.fromDip({ x: p.x, y: p.y, width: 0, height: 0 });
  return { x, y };
};
const c3Pointer = () => space.pointToC3(pointer());
/** Placement units per point on the display under `p` (placement space), else on the main one. */
function unitAt(p: Point): number {
  const screens = space.screens(), on = screens.find((s) => boxContains(s.frame, p)) ?? screens[0];
  return on ? placementScale(on.frame, toDip) : 1;
}
/** Her figure in C3 global points: her visual rect, else her body's, else her hit capsules' box; null without them. */
const avatarFigure = (): Box | null => {
  const s = placer?.anchorSample(), r = s?.visual ?? s?.body;
  return r ? space.rectToC3(r) : hostLink.avatarBodyBox ?? null;
};
/** Each of the user's mouse presses anywhere, in C3 global points. */
const presses = (listener: (at: Point) => void) => watchers?.onMouseDown(listener) ?? (() => {});
const overlayWindowOptions = () => ({ ...overlayOptions(), width: 100, height: 100, webPreferences: pagePreferences() });
function overlayWindow(level: Overlay): BrowserWindow {
  const win = new BrowserWindow(overlayWindowOptions());
  makeOverlay(win, level, macAddon);
  guardWebContents(win.webContents, 'stack', webGuard);
  return win;
}
const overlays = new Overlays({
  makeWindow: overlayWindow, ops: () => stackOps(), toDip, fromC3: space.rectFromC3, screens: space.screens, figure: avatarFigure, mouseDowns: presses,
  register: (contents, page, overlayOps) => pages.set(contents.id, { surface: 'stack', page, ops: overlayOps }),
  unregister: (id) => pages.delete(id),
});
const reports = rendererReports({
  agentd: agentdClient, agentdRunning: () => agentdState.kind === 'running', settings: readObject,
  dockOpen: () => desktop?.holdsWalks ?? false, reducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
  log: hostlinkLog,
  companionLog,
  playbackChanged: () => desktop?.pushState(),
  withBodyState: forwarding.withBodyState,
});
const drops = new DropHandover({
  desktop: () => desktop && { addDrop: (items, truncated) => desktop!.source.addDrop(items, truncated), notice: (text) => desktop!.notice(text) },
  importMotion: (files) => importMotion(mainCtx!, async () => files),
  dance: (paths) => opsDance(mainCtx!, openMainAt)(paths),
});
const hostLink = new HostLink({
  path: transport === 'pipe' ? hostPipePath(supportDir) : hostSocketPath(supportDir, process.getuid?.() ?? 0),
  transport, pid: process.pid, build: { version: app.getVersion(), git: (typeof AAC_BUILD_GIT === 'string' && AAC_BUILD_GIT) || 'unknown' },
  defaultCharacter: () => childCharacter(config) || null,
  cursor: c3Pointer,
  // Annotated: `watchers` is made from this link, so its type cannot come from here.
  buttonsDown: (): boolean => watchers?.buttonsDown ?? false,
  traceEpoch: () => nextTraceEpoch(supportDir),
  recordError: (e) => recordError(supportDir, e),
  onAvatarShown: () => {
    shownAt = performance.now();
    raiseOverlays();
  },
  onTrace: forwarding.onTrace, onBehaviorReceipt: forwarding.onBehaviorReceipt, onMotionState: forwarding.onMotionState, onUnitState: forwarding.onUnitState,
  onBodyState: forwarding.onBodyState, onBodyAction: forwarding.onBodyAction,
  onUserPlay: forwarding.onUserPlay, onMotionRequest: forwarding.onMotionRequest, onReaction: forwarding.onReaction, onDragBegin: forwarding.onDragBegin,
  ...reports.options,
  onClick: (e) => interaction.click(e),
  onRightDrag: (e) => interaction.rightDrag(e),
  onMoving: (on) => desktop?.setMoving(on),
  onDrop: (d) => drops.drop(d),
  onDragRelease: (at, excludedPids) => {
    if (readsUser) void dragRelease({ helper, settings: readObject, helperY: helperYFor(),
      mainHeight: () => screen.getPrimaryDisplay().bounds.height, desktop: () => desktop }, at, excludedPids);
  },
  onPoseState: (s) => camera.poses.state(s), onCameraGesture: (g) => camera.camera.gesture(g),
  onPresentationState: (s) => weather.state(s),
  fps: () => {
    const s = settingsNow();
    return { userFps: Number(s.render_fps) as UserFps, batteryLow: s.battery_low_fps as boolean };
  },
  log: hostlinkLog,
  remembered: rememberedLooks(supportDir, configPath),
  ...(readsUser && { onSurfaceTrack: (e): void => watchers?.track(e) }),
});
hostLink.on(reports.linkEvent);
hostLink.on((e) => { if (e.kind === 'lost') forwarding.linkLost(); });
hostLink.on((e) => resendOverrides(hostLink, configPath, e, hostlinkLog));
const looks = new AvatarLooks({ link: hostLink, supportDir, configPath,
  log: companionLog });
looks.start();
const lookThumbs = new LookThumbs({ dir: join(supportDir, 'look-thumbs'), link: hostLink,
  log: companionLog });
const weather = new WeatherDriver({ link: hostLink,
  settings: readObject,
  log: hostlinkLog });
const camera = shellCamera({ link: hostLink, configPath, avatarPid: () => renderer.pid,
  save: (values) => saveSettings(configPath, values), settingsChanged: (keys) => settingsChanges.changed(keys),
  restartAvatar: () => { void renderer.restart(); },
  figure: avatarFigure,
  overlay: (target) => overlays.makeCamera(target),
  log: companionLog });
const play = new DesktopPlay();
hostLink.on((e) => {
  const changed = e.kind === 'lost' ? play.lost() : e.kind === 'message' && e.message.type === 'action_played' && play.played(e.message as ActionPlayed);
  if (changed || e.kind === 'hello' || e.kind === 'lost') desktop?.pushState();
});
let placer: AvatarPlacer | null = null;
let cardTable: CardTable | null = null;
const annotations = annotationFeed({ hidden: () => hostLink.hidden, overlay: () => overlays.annotation,
  point: (ids) => watchers?.point(ids), log: companionLog });
const renderer = new RendererSupervisor({
  config, reload: () => loadConfig(configPath), settings: readObject, state: () => configStore.read(join(supportDir, 'state.json')) ?? {},
  character: () => childCharacter(config),
  placement: (character) => placer?.launchPlacement(character) ?? null, link: hostLink,
  captureDir: CAPTURE_DIR, platform: shellPlatform(), previewRendezvous: () => addon?.rendezvous() ?? undefined, props: propsFile,
  onStatus: (state) => {
    rendererState = state;
    helper.ownPidsChanged();
    syncAttentionDemand();
    runtimeChanged();
  },
  onFailed: tellAvatarFailed,
});
hostLink.on((e) => {
  if (e.kind !== 'message' ? ['hello', 'lost', 'character', 'appearance'].includes(e.kind) : ['placement', 'playback', 'stats'].includes(e.message.type)) avatarChanged();
});
hostLink.on((e) => { if (e.kind === 'watchdog' && e.pid === renderer.pid) renderer.kill(e.reason); });
const services = new Map(SERVICE_IDS.map((id) => [id, new ServiceSupervisor({
  id, config, watcherScript: WATCHER, pythonFlags: PYTHON_FLAGS,
  onStatus: () => runtimeChanged(),
})]));
/** 重启后台, 重启子进程 and a saved record start the services (all, or `only`) again with config.json read again; a
 *  settings save (`changed`) only those config.json changed. */
function restartServices(what: string, only?: ServiceId | 'changed'): void {
  let fresh: Config;
  try {
    fresh = loadConfig(configPath);
  } catch (e) {
    companionLog(`restart ${what}: config.json unreadable: ${errorText(e)}`);
    return;
  }
  for (const [id, service] of services) {
    if (only === 'changed') void service.restartIfChanged(fresh);
    else if (only === undefined || id === only) void service.restart(fresh);
  }
}
let voiceAsked = false;
const supervisor = new AgentdSupervisor({
  config, reload: () => recompose(loadConfig(configPath)), launcherScript: config.agentdLauncher ?? LAUNCHER, pythonFlags: PYTHON_FLAGS,
  ...(packaged?.composition.hostRequires.C6 !== undefined && { c6Contract: packaged.composition.hostRequires.C6 }),
  // This build's own release: a newer one's engines can need a newer bundled Python, and releases/latest skips prereleases.
  ...(typeof AAC_UPDATE_REPO === 'string' && PACKED !== null
    && { componentIndex: `${AAC_UPDATE_REPO}/releases/download/v${PACKED.version}/components-index.json` }),
  character: childCharacter,
  privacyConfigPath: configPath, uiLanguage: uiLanguageNow, resolveProxy: (url) => session.defaultSession.resolveProxy(url),
  putProxies: (proxies) => agentdClient.request('PUT', '/network/proxies', proxies).then((r) => r.status === 204, () => false), onStatus: (state) => {
    agentdState = state;
    runtimeChanged();
    // After the state: a page that waits for the end reads there how it ended.
    if (state.kind === 'running' || state.kind === 'failed') agentdRestart.over();
    // Before agentd first runs there is no ui-runtime.json; connecting earlier only grows the reconnect backoff.
    if (state.kind === 'running') {
      // A `--config` run may point the browsers at itself (its pages need them) and never removes the installed app's registration.
      if (!explicitConfig || supervisor.plugins.screen_awareness) void syncBrowserHost(supervisor.plugins.screen_awareness, { supportDir, agentdStateDir: config.agentdStateDir,
        python: config.python, pythonFlags: PYTHON_FLAGS, script: resolve(config.agentdDir, '..', 'browser', 'native_host.py'),
        ...browserHostPlaces(), platform: shellPlatform(), log: companionLog });
      store.start();
      void seedTts(state);
      renderer.startIfStopped();
      const ready = blockedStartup === null ? switcher.agentdReady() : Promise.resolve();
      void ready?.then(() => {
        if (agentdState !== state) return;
        pushToTalk?.refreshLocale();
      });
      installs.run(() => agentdState === state).catch((e: unknown) => companionLog(`components a choice needs not downloaded: ${errorText(e)}`));
      void observation.load().then(() => menus.refreshIcon());
      reports.agentdReady();
      if (hotkeysReading !== null) syncHotkeys();
      // A first launch: 语音 by whether her voice would be slow on this machine, asked once per app run; a change restarts agentd and its services.
      if (!voiceAsked) {
        voiceAsked = true;
        void firstVoiceLaunch({ agentd: agentdClient, read: readObject, save: (values) => saveSettings(configPath, values) }).then((on) => {
          if (on === null) return;
          log(`first launch voice ${on ? 'on' : 'off: her voice would be slow on this machine'}`);
          settingsChanges.changed(['plugins.voice']);
          if (on !== supervisor.plugins.voice) agentdRestart.restart(false);
        }, (e) => log(`first launch voice not set: ${errorText(e)}`));
      }
    }
    desktop?.agentd(state.kind === 'running');
    if (state.kind !== 'running') annotations.clear();
    syncTalk(switcher.busy === true);
    syncAttentionDemand();
    context?.agentd(state.kind === 'running' && plan().has('context'));
    live?.agentd(state.kind === 'running');
    control?.agentd(state.kind === 'running');
    if (state.kind !== 'running' || !supervisor.plugins.motion_capture) endLiveFollows();
    recorders?.agentd(state.kind === 'running');
  },
});
const agentdRestart = coalescedRestart((full) => { void supervisor.restart(); restartServices('backend', full ? undefined : 'changed'); },
  (restarting) => runtime.set({ restarting }));
const installs = startInstalls({
  agentd: agentdClient, used: () => composition?.inUse ?? null, saved: () => settingValues(readObject()), wait: sleep,
  changed: (list) => runtime.set({ installs: list }), restart: (id) => agentdRestart.restartSoon([id]),
});
/** shellPlan of the plug-ins agentd runs with: a 重启后台 after a plug-in changed applies it to what starts with agentd. */
const plan = (): ReadonlySet<Subsystem> => shellPlan(supervisor.plugins ?? DEFAULT_PLUGINS);
/** The platform addon: on macOS the preview's Mach rendezvous with the renderer and the desktop panels' `setPreventsActivation`,
 *  on Windows the preview's named pipe and the foreground our windows give back. */
const nativeAddon = previewAddon(join(import.meta.dirname, 'native/preview.node'));
const macAddon = nativeAddon && 'mac' in nativeAddon ? nativeAddon.mac : null;
watchForeground(nativeAddon);
const addon: PreviewAddon | null = nativeAddon === null ? null : 'mac' in nativeAddon ? macTransport(nativeAddon.mac) : new PipeTransport({
  addon: nativeAddon.pipe, name: previewPipePath(supportDir, process.pid), log,
  gpu: async () => {
    // Shorter than the session's first-frame timeout, so a GPU process that never reports fails the adapter check first.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('no GPU info within 10000 ms')), 10_000); });
    try {
      return await Promise.race([(async () => { await gpuReported; return activeDevice(await app.getGPUInfo('complete')); })(), late]);
    } finally {
      clearTimeout(timer);
    }
  },
});
const preview = (() => {
  if (!addon || addon.rendezvous() === null) return null;
  const catalog = config.characterCatalog;
  return new PreviewController({
    view: new WindowPreview({ addon, window: () => mainWindow, log }),
    avatar: () => ({ character: shownCharacter() || null, appearance: hostLink.currentAppearance,
      hiddenLayers: hostLink.hiddenLayers }),
    library: async (id) => (catalog ? loadMotionLibrary(catalog, id, shellPlatform()) : null),
    modSettings: (id) => looks.modSettings(id) ?? {},
    renderArgs: () => [...lookArguments(readObject()), '--agentic-complex-scene-stage', 'charinfo'],
  });
})();
/** The current character for the pages; null while the one to start with is damaged. */
const shownCharacter = () => (blockedStartup === null ? currentCharacterOf(switcher, hostLink, launched) : null);
/** The renderer restart after a package write; the preview keeps each action's old bundle until told. */
const restartAfterPackageChange = () => { void renderer.restart(); preview?.packagesChanged(); };
const switcher = (() => {
  const sw = new CharacterSwitch(linkSwitchPorts({
    link: hostLink, supportDir, agentd: agentdClient,
    agentdRunning: () => agentdState.kind === 'running', restartAvatar: () => { void renderer.restart(); },
    renderable: (id) => !hostLink.hidden && config.characters.find((c) => c.id === id)?.renderEnabled !== false,
    known: (id) => config.characters.some((c) => c.id === id),
    log: companionLog,
  }));
  hostLink.on((e) => { if (e.kind === 'character' && blockedStartup === null) sw.avatar(e.event); });
  return sw;
})();
const unloadable = config.characterCatalog ? new UnloadablePackages(catalogPackage(config.characterCatalog)) : null;
if (unloadable) hostLink.on((e) => { if (e.kind === 'character') unloadable.follow(e.event); });

async function recoverRole(id: string, repaired = false, owner?: CharacterHold): Promise<RoleRecovery | null> {
  if (blockedStartup === null || (repaired && blockedStartup !== id)) return null;
  if (!config.characters.some((c) => c.id === id)) return { ok: false, stage: 'prepare', reason: 'unknown_character' };
  const hold = owner ?? switcher.hold();
  if (!hold || !switcher.ownsHold(hold)) return { ok: false, stage: 'prepare', reason: 'busy' };
  try {
    return await activateRole(id, config, startupTool(config), () => {
      blockedStartup = null;
      void supervisor.restart();
      void renderer.restart();
    });
  } catch (error) {
    companionLog(`character recovery ${id}: ${errorText(error)}`);
    return { ok: false, stage: 'prepare', reason: 'load_failed' };
  } finally {
    if (!owner) hold.release();
  }
}
const mmdSync = config.characterCatalog ? shellMmdSync({
  catalog: config.characterCatalog,
  runTool: (script, args, progress, signal) => runAgentdTool(config.python, PYTHON_FLAGS, config.agentdDir, script, args, progress, signal),
  reload: () => reloadAvatar({ switcher, supervisor: { restartAvatar: restartAfterPackageChange },
    log: companionLog }, hostLink),
  current: () => switcher.current,
  log: (line) => companionLog(`AVATAR ${line}`),
}) : null;
const characterName = (id: string) => config.characters.find((c) => c.id === id)?.name ?? id;
const titleOverlay = new TitleOverlay({
  url: `${ORIGIN}/stack.html#/title`,
  makeWindow: () => {
    const win = overlayWindow('title');
    reloadOnceGone(win, `${ORIGIN}/stack.html#/title`, (line) => companionLog(`title window ${line}`));
    return win;
  },
  toDip,
  screen: () => titleScreen(placer?.currentScreen() ?? null, space.screens()),
  names: (id) => (config.characterCatalog ? titleNames(config.characterCatalog, id) : null)
    ?? { name: characterName(id), en: '' },
  enabled: () => readObject().switch_title !== false,
  log: companionLog,
});
/** Her pronoun, in the shell's text and the pages'. */
const genderOf = (id: string | null) => {
  const gender = config.characterCatalog && id ? catalogGender(config.characterCatalog, id) : undefined;
  setCharacterGender(gender);
  return { gender: gender ?? null };
};
runtime.set(genderOf(launched || null));
avatarChanged();
switcher.onChange = (view) => {
  avatarChanged();
  runtime.set({ character: view, ...(!view.switching && genderOf(view.current)) });
  titleOverlay.view(view);
  if (danceOn({ config: { path: configPath } })) void mmdSync?.sync.follow(view.current);
  syncTalk(view.switching);
  menus.refreshIcon();
};
let talking = false;
/** No 按住说话 while the character switches. The panels' voice mark follows it. */
function syncTalk(switching: boolean): void {
  const on = agentdState.kind === 'running' && !switching && plan().has('pushToTalk');
  pushToTalk?.agentd(on);
  hotkeys?.talk(on && pushToTalk !== null);
  if (on === talking) return;
  talking = on;
  desktop?.pushState();
}
const store = new AgentStore(runtimePath, undefined, companionLog, (connection) => runtime.set({ connection }));
store.subscribe((e) => {
  if (e.event === 'speech_failed') return desktop?.source.speechFailed(e.data);
  const tts = e.event === 'voice_state' ? agentdTts(e.data) : null;
  if (!tts) return;
  runtime.set({ tts });
  desktop?.source.setVoiceBase(JSON.parse(e.data));
});
/** agentd's `connections` diagnostics; null when it does not answer. */
async function readConnections(): Promise<unknown> {
  try {
    const reply = await agentdClient.text('GET', '/diag/state?block=connections');
    return reply.status === 200 ? JSON.parse(reply.body) : null;
  } catch (e) {
    companionLog(`voice state: /diag/state failed: ${errorText(e)}`);
    return null;
  }
}
/** agentd sends voice_state only on a change: the voice it starts with is read once per run, unless a change came first. */
async function seedTts(run: ChildState): Promise<void> {
  const body = await readConnections(), tts = diagTts(body);
  if (agentdState !== run || tts === null || runtime.snapshot().tts.state !== 'unknown') return;
  runtime.set({ tts });
  desktop?.source.setVoiceBase((body as { connections: { tts: unknown } }).connections.tts);
}
store.subscribe((e) => { if (e.event === 'components_changed') installs.ended(e.data); });
store.subscribe((e) => turnMarks.feed(e));
store.subscribe((e) => void handleNudge(e, hostLink, helper, { helperY: helperYFor(), mainHeight: () => screen.getPrimaryDisplay().bounds.height },
  companionLog));
store.subscribe(annotations.receive);
store.subscribe((e) => handleSettingsChanged(e, settingsKeysChanged));
function settingsKeysChanged(keys: string[]): void {
  settingsChanges.changed(keys);
  if (keys.includes('reply_language') || keys.includes('ui_language')) pushToTalk?.refreshLocale();
  if (keys.includes('plugins.dance') && !danceOn({ config: { path: configPath } })) mmdSync?.sync.cancel();
}
const sharedBlacklist = readsUser || process.argv.includes('--control')
  ? new BlacklistFile(join(config.agentdStateDir, 'blacklist.json'), (e) => recordError(supportDir, e))
  : null;
let axWatch: AxWatchMux | null = null;
let workspaceWatch: WorkspaceWatch | null = null;
const helper = new HelperSupervisor({
  executable: helperExecutable(APP_DIR, undefined, CONTENTS), supportDir, clientVersion: app.getVersion(),
  ownPids: () => ownPids(),
  onStatus: (state) => {
    helperState = state;
    runtimeChanged();
    const running = state.kind === 'running';
    if (running) void screenKeys.read();
    axWatch?.helper(running);
    pushToTalk?.helper(running);
    attention?.helper(running);
    watchers?.helper(running);
    recorders?.helper(running);
    context?.helper(running);
    live?.helper(running);
    control?.helper(running);
  },
  onEvent: (e) => {
    workspaceWatch?.event(e.event, e.data);
    axWatch?.event(e.event, e.data);
    pushToTalk?.event(e.event, e.data);
    attention?.event(e.event, e.data);
    watchers?.event(e.event, e.data);
    recorders?.event(e.event, e.data);
    live?.event(e.event, e.data);
    helperDisplays?.event(e.event, e.data);
    control?.event(e.event, e.data);
  },
});
/** The app's own processes: none of their windows is the user's. */
const ownPids = (): number[] => [process.pid, helper.pid, renderer.pid].filter((pid) => pid !== undefined);
const screenKeys = new DisplayKeys((op) => helper.request(op), (line) => appendLog(supportDir, 'placement', line),
  savedDisplayKeys(supportDir));
axWatch = readsUser ? new AxWatchMux(helper) : null;
workspaceWatch = readsUser ? new WorkspaceWatch(helper) : null;
const processHistory = new ProcessHistory();

const noPushToTalk = process.argv.includes('--no-push-to-talk');
function savedVoiceHotkey(): string {
  const key = readObject().voice_hotkey;
  return typeof key === 'string' ? key : current({}, null, shellPlatform()).values.voice_hotkey as string;
}
const pushToTalk = !noPushToTalk ? new PushToTalk(savedVoiceHotkey(), {
  helper,
  platform: shellPlatform(),
  sharedVoice: () => collaboration.press(),
  onDockEnd: () => desktop?.endDockTalk(),
  onAvailability: () => collaboration.syncVoice(),
  agentd: agentdClient.text.bind(agentdClient),
  marks: turnMarks,
  stopSpeech: (generation) => { hostLink.stopSpeech(generation); },
  onHint: (hint) => {
    desktop?.source.setVoiceHint(hint);
    menus.refreshIcon();
  },
  onRecording: () => menus.refreshIcon(),
  escape: {
    hold: (pressed) => {
      if (!globalShortcut.register('Escape', pressed)) companionLog('VOICE escape_failed');
    },
    release: () => globalShortcut.unregister('Escape'),
  },
  locale: () => replyLocale(agentdClient.json.bind(agentdClient), i18n.language as UiLanguage),
  micDevice: () => settingsNow().mic_device as string,
  frontWindow: (): Promise<LookWindow | null> => voiceFrontWindow((supervisor.plugins ?? DEFAULT_PLUGINS).screen_reading,
    attention?.reading ?? false, attention?.lastSample ?? null, ownPids(),
    async () => attention?.frontNow() ?? null),
  now: Date.now,
  after,
  log: companionLog,
  notify: (title, body) => new Notification({ title, body }).show(),
  refused: (kept) => {
    if (kept !== null) {
      try {
        saveSettings(configPath, { voice_hotkey: kept });
      } catch (e) {
        companionLog(`VOICE kept hotkey not saved: ${errorText(e)}`);
      }
    }
    settingsChanges.changed(['voice_hotkey']);
  },
  savedHotkey: savedVoiceHotkey,
}) : null;
let collaborating = false;
const attention = workspaceWatch && axWatch && sharedBlacklist ? shellAttention({
  helper, workspace: workspaceWatch, axWatch,
  blacklist: sharedBlacklist, agentd: agentdClient,
  settings: peekObject, plan, media: attentionMediaNeeded,
  ownPids,
  userSpeaking: () => pushToTalk?.speaking ?? null,
  log: companionLog,
  // The renderer's only pause for lock and sleep.
  onSystemPaused: (paused) => {
    if (paused) endLiveFollows();
    hostLink.setSystemPaused(paused);
    desktop?.pushState();
  },
  onSample: (s, freshWorkspace) => {
    watchers?.sampled(s, freshWorkspace);
    recorders?.sampled(s);
    context?.update(s, freshWorkspace);
    live?.sampled(s);
  },
  onIntake: (on) => { recorders?.intake(on); context?.intake(on); },
  helperY: helperYFor(),
  ownCaptureRecent: (): boolean => (context?.ownCaptureRecent() ?? false) || (live?.ownCaptureRecent() ?? false) || mocap.captureRecent(),
}) : null;
function attentionMediaNeeded(): boolean {
  return plan().has('attention') || rendererState.kind === 'running' || watchers?.captureHidden === true;
}

function syncAttentionDemand(): void {
  const recovering = hideReason === 'capture';
  // Collaboration and live mocap need the lock and focus signals even during renderer startup. It never enables /context/attention.
  const needed = collaborating || mocap.active || attentionMediaNeeded() || recovering || plan().has('context');
  attention?.agentd(agentdState.kind === 'running' && needed);
}

/** Seconds since the last key press from the attention sample; falls back to Electron's system idle time before one arrives or when input sensing is off. */
const readKeyIdle = () => attention?.lastSample?.input?.idles.key ?? powerMonitor.getSystemIdleTime();
/** `POST /behavior/window_scene`: a reply later than SCENE.answer no longer counts, so the post gives up within it. */
const sceneClient = new AgentdClient(agentdClient.runtimePath, 0.75);
/** This process to agentd, whose scene seq starts over with it. */
const sceneSession = randomUUID();
const watchers = workspaceWatch ? shellWatchers({
  helper, workspace: workspaceWatch, link: hostLink, saved: peekObject,
  cursor: c3Pointer,
  mainHeight: () => screen.getPrimaryDisplay().bounds.height,
  unitAt: (p) => unitAt(space.pointFromC3(p)),
  ownPids,
  attention: () => attention,
  // Not posted before agentd runs: the scene heartbeat sends the latest one then.
  windowScene: async (seq, scene) => agentdState.kind === 'running'
    ? agentdPost(sceneClient)('/behavior/window_scene', { session: sceneSession, seq, scene }) : { status: 0, body: null },
  avatarHidden: () => hostLink.hidden, setHidden: (hidden, reason) => { setAvatarHidden(hidden, reason); },
  log: companionLog,
  linkLog: (line) => appendLog(supportDir, 'hostlink', line),
}) : null;
const recorders = workspaceWatch && axWatch && sharedBlacklist ? shellRecorders({
  helper, axWatch, workspace: workspaceWatch, blacklist: sharedBlacklist, agentd: agentdClient,
  saved: peekObject, ownPids, plan,
  log: companionLog,
}) : null;
const context = axWatch && sharedBlacklist ? shellContext({
  helper, axWatch, blacklist: sharedBlacklist, agentd: agentdClient, plan,
  settings: readObject, attention: () => attention, refreshAttention: () => attention?.refresh(),
  ownPids,
  log: companionLog,
  onLook: lookReceipt(() => desktop),
}) : null;
store.subscribe((e) => context?.feed(e));
const collaboration: CollaborationPanel = new CollaborationPanel({
  preload: PRELOAD, client: agentdClient, addon: macAddon,
  changed: () => {
    if (!collaboration.voiceSelected()) pushToTalk?.endSharing();
    desktop?.pushState();
  },
  voiceAvailable: () => !!pushToTalk?.canShare,
  verifyFocus: () => focusClear(helper),
  avoid: () => {
    const sample = placer?.anchorSample(), body = sample?.visual ?? sample?.body;
    return [...(body ? [body] : []), ...desktop?.visibleCards() ?? []].map(toDip);
  },
  log: message => companionLog('LIVE panel ' + message),
  draftTarget: () => live?.draftTarget() ?? null,
  dictation: pushToTalk ? { recorder: pushToTalk.recorder,
    locale: () => replyLocale(agentdClient.json.bind(agentdClient), i18n.language as UiLanguage) } : undefined,
  // The saved scope and quality, not the ended session's.
  restart: async (options) => { await collaborate('start', options); },
  withdraw: cause => live?.withdraw(cause),
});

function collaborationAreas(): KeepClearRect[] {
  if (!collaborating || hostLink.hidden) return [];
  const panel = collaboration.frame();
  const areas: KeepClearRect[] = panel ? [{ kind: 'dialog', frame: space.fromDip(panel) }] : [];
  for (const frame of overlays.annotation?.occupied() ?? []) areas.push({ kind: 'control', frame });
  return areas;
}
const collaborate = collaborationEntry({
  client: agentdClient,
  enabled: () => !!live && supervisor.plugins.screen_live === true,
  paused: () => !attention?.reading || hostLink.hidden,
  focus: () => collaboration.focus(),
  permissions: () => helper.request('permissions.status', { kinds: ['screenRecording', 'accessibility'] }),
  scope: () => settingsNow().live_scope as Scope,
  consented: () => seenIn(configPath).includes('live_consent'),
  notice: async scope => {
    const copy = i18n.t('appMain:liveEntry', { returnObjects: true });
    const { response } = await dialog.showMessageBox({ type: 'info', message: copy[scope], detail: copy.cost,
      buttons: [copy.start, i18n.t('appMain:dialog.cancel')], defaultId: 0, cancelId: 1, noLink: true });
    return response === 0;
  },
  consent: () => { markSeen(configPath, 'live_consent'); },
  inform: issue => {
    const copy = i18n.t('appMain:liveEntry', { returnObjects: true });
    void dialog.showMessageBox({ type: 'info', message: copy[issue], buttons: [i18n.t('appMain:dialog.ok')] });
  },
});
const media = new ScreenReader(PRELOAD);
const helperDisplays = helperSharesDisplays() ? new HelperDisplays({
  page: media, helper,
  screens: () => screen.getAllDisplays().map(d => ({ id: d.id, bounds: captureBounds(screen, d.bounds) })),
  log: companionLog,
}) : null;
const avatarExcluded = () => rendererExcludesCapture() && readObject().hide_on_screen_capture !== false;
protectOverlays(avatarExcluded);
const frames: FrameHub | null = sharedBlacklist && new FrameHub({
  reader: helperDisplays ?? media, displays: helperDisplays ? () => helperDisplays.displays() : displays, screens: displays, cursorScreen, helper,
  blacklist: () => sharedBlacklist.rules(),
  drawing: () => overlays.annotation?.drawingWindow ?? null,
  panelBounds: () => collaboration.bounds(),
  avatar: () => {
    const pid = renderer.pid, windowId = hostLink.avatarWindowNumber;
    if (!pid || !windowId) return null;
    const box = avatarFigure();
    if (!box) return null;
    return { pid, windowId, bounds: { x: box.x, y: helperYFor()(box.y, box.h, screen.getPrimaryDisplay().bounds.height), width: box.w, height: box.h } };
  },
  uncaptured: ids => helperDisplays ? helperDisplays.uncaptured(ids) : avatarExcluded() ? ids.filter(id => id === hostLink.avatarWindowNumber) : [],
  avatarExcluded,
  ownPids,
  paused: () => !attention?.reading || hostLink.hidden, front: () => attention?.lastSample ?? null,
  panelFocused: () => collaboration.holdingFocus(),
});
const mocap = new MocapLive({ frames, link: hostLink, enabled: () => supervisor.plugins.motion_capture === true, changed: syncAttentionDemand });
const live = sharedBlacklist && attention ? new LiveStream({
  helper, agentd: agentdClient, frames: frames ?? undefined,
  pixels: picture => {
    const image = nativeImage.createFromBuffer(Buffer.from(picture.data, 'base64'));
    const size = image.getSize();
    return size.width === picture.width && size.height === picture.height ? image.toBitmap() : null;
  },
  measurePage: (at, surface) => measurePage(at, surface,
    () => nativeImage.createFromBuffer(Buffer.from(surface.picture.data, 'base64'))),
  allowText: () => allowsOCR(contextPolicy(readObject())),
  panel: (id, desktop, standby) => {
    collaborating = id !== null;
    syncAttentionDemand();
    collaboration.show(hostLink.hidden ? null : id, desktop, standby && !hostLink.hidden);
  },
  changed: status => {
    collaboration.state(status);
    hostLink.actingThrough = status.phase === 'acting';
    overlays.annotation?.prepareAction(status.phase === 'acting' && status.receiving && !hostLink.hidden);
    desktop?.pushState();
  },
  notice: (code, request) => collaboration.notice(code, request),
  panelFocused: () => collaboration.holdingFocus(),
  feed: (onEvent, onReload) => store.subscribe(onEvent, onReload),
  enabled: () => supervisor.plugins.screen_live ?? false,
  blacklist: () => sharedBlacklist.rules(),
  ownPids,
  paused: () => !attention.reading || hostLink.hidden,
  now: Date.now,
  log: companionLog,
}) : null;
/** The computer control host over the helper (src/main/control/shell.ts), for agentd's desktop tools, whatever the plug-ins:
 *  it refuses reading while screen_reading and computer_use are off in config.json and acting while computer_use is off; none
 *  with `--no-attention` unless `--control` is given (sharedBlacklist). */
const control = sharedBlacklist ? shellControl({
  helper, blacklist: sharedBlacklist, supportDir, configPath,
  saved: (path) => loadConfig(path),
  sharedCrop: target => frames?.control(target) ?? Promise.resolve(null),
  ownPids,
  panelFocused: () => collaboration.holdingFocus(),
  log: companionLog,
  onState: (state) => {
    desktop?.source.setComputerUse(state);
    desktop?.pushState();
  },
}) : null;
if (control) store.subscribe((e) => control.feed(e));
const observation = new ObservationControl({
  request: agentdClient.json.bind(agentdClient),
  paused: () => attention?.pauseIntake(),
  changed: () => {
    menus.refreshIcon();
    desktop?.pushState();
  },
});
store.subscribe((e) => observation.receive(e));
const diagStream = new FeedClient(runtimePath, '/diag/stream',
  (line) => companionLog(`DIAG ${line}`));
const diagSource = new SharedSource((emit) => diagStream.start((e) => emit({ event: e.event, id: e.id ?? null, data: e.data })),
  () => diagStream.stop());

/** The surface, document state and, for a desktop panel, its own ops of each web contents that has the bridge, by id. */
const pages = new Map<number, { surface: Surface; page: PageSession; ops?: ReadonlyMap<string, Handler<PageSession>> }>();
const pageContents = new WeakMap<PageSession, WebContents>();
let desktop: DesktopAssembly | null = null;
runtime.events.subscribe(() => desktop?.pushState());
let mainWindow: BrowserWindow | null = null;
/** Where the user left the main window at its last close; null before one. */
let mainPlace: { bounds: Rectangle; maximized: boolean } | null = null;
/** Every quit (the menus' 退出, Cmd+Q, a signal, an update, the system's shutdown on macOS) passes `before-quit` before it
 *  closes the windows: the main window then closes instead of hiding. */
let quitting = false;
app.on('before-quit', () => { quitting = true; });
/** Held so the tray icon is not garbage collected. */
let tray: Tray | null = null;
/** null when web/dist is missing: the main window then shows `webMissingPage`. */
let serve: UiServe | null = null;
let ops: ReadonlyMap<string, Handler<PageSession>> = new Map();
let mainCtx: OpsContext | null = null;
/** 屏幕识读, 显示 / 隐藏角色 and 读取选中文字; registered once the app is ready and re-synced when `plan()` changes. */
let hotkeys: ShellHotkeys | null = null;
/** null until the keys were first registered. */
let hotkeysReading: boolean | null = null;
/** `settings.onChange`: config.json keys something other than a settings page changed. */
const settingsChanges = new SettingsChanges();
settingsChanges.subscribe(() => {
  attention?.refresh();
  desktop?.pushState();
  protectOverlays(avatarExcluded);
});
const hotkeyRecorder = new HotkeyRecorder({ helper, platform: shellPlatform(), pause: (on) => pushToTalk?.pause(on) });
let hideReason: string | null = null;
const webGuard: WebGuardPorts = {
  origin: ORIGIN,
  openExternal: (url) => { void shell.openExternal(url); },
  popUpMenu: (contents, items) => Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(contents) ?? undefined }),
  uiLog: logPath(supportDir, 'ui'),
  ...(DEV_WEB !== null && { devLog: log }),
  recordError: (e) => recordError(supportDir, e),
};
/** Saves rows by web id as the settings page does, with the save's live effects. */
const saveRows = async (changes: Record<string, unknown>) =>
  (await ops.get('settings.save')!([changes], new PageSession(() => {}))) as { error?: string };
const interaction = interactionShell({
  request: agentdClient.text.bind(agentdClient),
  settings: readObject, link: hostLink, desktop: () => desktop,
  saveSettings: saveRows,
  openChat: () => openMainAt(MENU_ROUTES.conversation),
  onContextMenu: (at, held) => {
    if (desktop) desktop.openWheel(space.pointFromC3(at), held);
    else companionLog('wheel: no desktop panels to open it in');
  },
  onRingPointer: (phase, at) => desktop?.ringPointer(phase, space.pointFromC3(at)),
  log: companionLog,
});

function webMissingPage(): string {
  const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  const [title, text] = bootstrapError !== null ? [i18n.t('appMain:missing.bootstrapFailed'), errorText(bootstrapError)]
    : CONTENTS !== null ? [i18n.t('appMain:missing.webUi'), i18n.t('appMain:missing.webUiText')]
      : [i18n.t('appMain:missing.webDist'), i18n.t('appMain:missing.webDistText', { path: WEB_DIST })];
  const body = `<h2>${title}</h2>
<p>${escape(text)}</p>${bootstrapError === null ? `\n<p>${i18n.t('appMain:missing.stillRunning')}</p>` : ''}`;
  const html = `<!doctype html><meta charset="utf-8"><title>Agentic Complex</title>
<body style="font: 15px system-ui; margin: 48px; color: #222">
${body}</body>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

const glassOnSystem = glassSupported(shellPlatform(), release());
const appearanceNow = () => appearanceOf(settingsNow(),
  glassOnSystem && !nativeTheme.prefersReducedTransparency);
const applyGuideAppearance = () => applyAppearance({ ...appearanceNow(), zoom: 1 }, shellPlatform(),
  { theme: nativeTheme, window: guide.window, panels: [] });
const isPanel = (contents: WebContents) => contents !== mainWindow?.webContents && contents !== guide.window?.webContents;
const applyAppearanceNow = () => {
  applyAppearance(appearanceNow(), shellPlatform(), { theme: nativeTheme, window: mainWindow, panels: webContents.getAllWebContents().filter(isPanel) });
  applyGuideAppearance();
};
app.on('web-contents-created', (_e, contents) => contents.on('dom-ready', () => {
  if (isPanel(contents)) applyAppearance(appearanceNow(), shellPlatform(), { theme: nativeTheme, window: null, panels: [contents] });
}));
const applyLanguageNow = () => {
  const language = uiLanguageNow();
  if (language === i18n.language) return;
  void i18n.changeLanguage(language);
  pushToTalk?.refreshLocale();
  setAppMenu();
  for (const contents of webContents.getAllWebContents()) contents.send(LANGUAGE_CHANNEL, language);
};

/** The main window on `route`, hidden. */
function makeMainWindow(route: string): BrowserWindow {
  const win = new BrowserWindow({
    ...mainWindowSize(screen.getPrimaryDisplay().workAreaSize), ...(mainPlace && keptBounds(mainPlace.bounds, screen.getAllDisplays().map((d) => d.workArea))), show: false, title: 'Agentic Complex',
    ...pageWindowOptions(),
    ...mainWindowGround(shellPlatform(), appearanceNow().glass),
    webPreferences: { ...pagePreferences(), backgroundThrottling: true },
  });
  const contents = win.webContents, id = contents.id;
  insertPageChrome(contents);
  contents.on('dom-ready', () => applyAppearanceNow());
  // Windows shows no menu bar to hold the app menu's page and close keys.
  contents.on('before-input-event', (e, input) => {
    if (closeShortcut(shellPlatform(), input)) {
      e.preventDefault();
      win.close();
      return;
    }
    const route = pageShortcut(shellPlatform(), input);
    if (route === null) return;
    e.preventDefault();
    openMainAt(route);
  });
  // Subscriptions and the live follow end with the document that made them.
  const page = windowPage(win, endLiveFollows);
  if (serve) {
    pages.set(id, { surface: 'main', page });
    guardWebContents(contents, 'main', webGuard);
  }
  reloadOnceGone(win, serve ? `${ORIGIN}/main.html` : webMissingPage(), (line) => companionLog(`main window ${line}`));
  win.on('unresponsive', () => companionLog('main window page unresponsive'));
  // A hidden page would keep its live capture of the screen running; macOS leaves a hidden fullscreen window's Space black.
  hideOnClose(win, closesOnceGone(contents, () => quitting || mocap.active || win.isFullScreen()), () => {
    mainPlace = { bounds: win.getNormalBounds(), maximized: win.isMaximized() };
    mainOpener.closed();
  });
  // maximize() shows a hidden window.
  if (mainPlace?.maximized) win.once('show', () => win.maximize());
  // Windows ends the session without `before-quit` (Electron's note on the event): a hide must not hold up its closes.
  win.on('query-session-end', () => { quitting = true; });
  win.on('closed', () => {
    pages.delete(id);
    if (mainWindow === win) mainWindow = null;
    installs.told();
  });
  void win.loadURL(serve ? `${ORIGIN}/main.html#${route}` : webMissingPage());
  mainWindow = win;
  camera.mainWindow(win);
  return win;
}

const mainOpener = mainWindowOpener({ current: () => mainWindow, make: makeMainWindow,
  go: (win, route) => pages.get(win.webContents.id)?.page.pushRoute(route), firstActivates: supportDir === DEFAULT_SUPPORT_DIR });

const trayImages = new Map<string, NativeImage>();
/** The picture `file` of menus/icon.ts, white on a dark Windows task bar. */
function trayIcon(file: string): NativeImage {
  const white = themedTrayIcon() && nativeTheme.shouldUseDarkColorsForSystemIntegratedUI, key = `${white} ${file}`;
  let image = trayImages.get(key);
  if (!image) {
    image = nativeImage.createFromBuffer(readFileSync(join(import.meta.dirname, '../tray', file)), { scaleFactor: 2 });
    if (white) {
      const { width, height } = image.getSize(), pixels = image.toBitmap({ scaleFactor: 2 });
      image = nativeImage.createFromBitmap(pixels.map((_, i) => pixels[i | 3]!) as Buffer, { width: width * 2, height: height * 2, scaleFactor: 2 });
    }
    trayImages.set(key, image = trayImage(image));
  }
  return image;
}

async function confirm(text: string): Promise<boolean> {
  const options = { type: 'question' as const, message: text, buttons: [i18n.t('appMain:dialog.cancel'), i18n.t('appMain:dialog.ok')], defaultId: 1, cancelId: 0 };
  const { response } = mainWindow?.isVisible() ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
  return response === 1;
}

async function pick(properties: ('openFile' | 'openDirectory')[], message: string, filters?: { name: string; extensions: string[] }[]) {
  // macOS shows the message, Windows only the title.
  const options = { properties, title: message, message, buttonLabel: i18n.t('appMain:picker.choose'), filters };
  // A sheet on a hidden main window never shows; a desktop card asks while the main window may be hidden.
  const parent = mainWindow?.isVisible() ? mainWindow : null;
  const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
}

let stackRegistry: ReturnType<typeof registry> | undefined;
/** The desktop panels' and overlays' ops, made at the first use, once what they read is up. */
const stackOps = () => stackRegistry ??= registry(opsContext('stack'));

/** The microphone inside an input box, of the chat page and of 快速输入. */
const dictationOps: [string, Handler<PageSession>][] = pushToTalk ? [['desktop.dictate', dictation<PageSession>({
  dictate: (page) => pushToTalk.dictate(pageContents.get(page) ?? null), endDictation: () => pushToTalk.endDictation() })]] : [];

function opsContext(surface: Surface): OpsContext {
  return {
    surface, routes, platform: shellPlatform(), glassSupported: glassOnSystem,
    config: { path: configPath, supportDir: config.supportDir, devResources: config.devResources, agentdStateDir: config.agentdStateDir },
    agentd: agentdClient, feedSource: store,
    diag: diagSource,
    components: () => composition?.inUse ?? null,
    supervisor: {
      state: () => supervisor.state, pid: () => supervisor.pid, ...agentdRestart, avatar: () => rendererState,
      restartAvatar: restartAfterPackageChange, avatarPid: () => renderer.pid,
      whileStopped: (work) => supervisor.whileStopped(work), resetLocalData: () => supervisor.resetLocalData(),
    },
    services: {
      view: (id) => services.get(id)!.view, start: (id) => services.get(id)!.begin(), stop: (id) => services.get(id)!.end(),
      restart: (id) => services.get(id)!.again(),
      saved: (id) => {
        restartServices('services save', id);
        void supervisor.restart();
      },
    },
    avatar: hostLink, setAvatarHidden,
    lookThumbs,
    // agentd sends no voice_state when its voice engine restarts: each read asks it for the pids again.
    processHistory, voicePids: async () => (agentdState.kind === 'running' ? diagVoicePids(await readConnections()) : null),
    looks, switcher, mmdSync,
    placement: placer,
    preview,
    mocapLive: mocap,
    helper,
    dropped: drops.dropped,
    turnMarks: surface === 'main' ? turnMarks : null,
    dockOpen: () => desktop?.holdsWalks ?? false, reducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
    library: {
      catalog: config.characterCatalog, get launched() { return launched; },
      hookCommand: hookCommand(config.python, config.agentdDir, supportDir,
        { port: config.agentdPort, stateDir: config.agentdStateDir }, shellPlatform(), PYTHON_FLAGS),
      runTool: (script, args, progress, signal) => runAgentdTool(config.python, PYTHON_FLAGS, config.agentdDir, script, args, progress, signal),
      recoverRole,
      unloadable: (id, pkg) => unloadable?.of(id, pkg) ?? null,
      rosterChanged: () => {
        try {
          const fresh = loadConfig(configPath);
          config.characters = fresh.characters;
          config.character = fresh.character;
          config.damagedCharacters = fresh.damagedCharacters;
          if (!switcher.busy) runtime.set(genderOf(switcher.current ?? null));
        } catch (e) {
          companionLog(`roster not refreshed: ${errorText(e)}`);
        }
      },
    },
    confirm,
    shell, clipboard,
    dialog: {
      pickFile: (purpose) => ({
        runtime_executable: () => pick(['openFile'], i18n.t('appMain:picker.runtime')),
        scope_file: () => pick(['openFile'], i18n.t('appMain:picker.scopeFile'), [{ name: i18n.t('appMain:picker.files'), extensions: SCOPE_FILE_TYPES }]),
        mocap_video: () => pick(['openFile'], i18n.t('appMain:picker.mocapVideo'), [{ name: i18n.t('appMain:picker.video'), extensions: ['mp4', 'mov', 'webm', 'mkv', 'avi'] }]),
        voice_model: () => pick(['openFile'], i18n.t('appMain:picker.voiceModel'), [{ name: i18n.t('appMain:picker.voiceModelType'), extensions: ['gguf'] }]),
        // macOS's panel takes the package or its folder; Windows's takes files only, and plugin_folder asks for a folder.
        plugin_package: () => pick(filesOrFolderProperties(false).filter((p) => p !== 'multiSelections'), i18n.t('appMain:picker.plugin'),
          [fileFilter(i18n.t('appMain:picker.pluginType'), ['acplugin', 'zip'])]),
      })[purpose](),
      pickFolder: (purpose) => pick(['openDirectory'], i18n.t(`appMain:picker.folders.${purpose}`)),
      saveFile: async (data, suggestedName) => {
        const options = { defaultPath: suggestedName };
        const result = mainWindow?.isVisible() ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) return false;
        writeFileSync(result.filePath, data, { mode: 0o600 });
        return true;
      },
    },
    app: { version: app.getVersion(), os: `${osName()} ${process.getSystemVersion()}`, buildGit: typeof AAC_BUILD_GIT === 'string' ? AAC_BUILD_GIT : '',
      build: bundleBuild(CONTENTS, companionLog, shellPlatform()), updateChannel: PACKED_UPDATE_CHANNEL },
    loginItem: {
      enabled: () => openAtLogin(app, configError === null && supportDir === DEFAULT_SUPPORT_DIR, windowsLauncher, explicitConfig),
      set: (on) => app.setLoginItemSettings(windowsLauncher ? { path: windowsLauncher, openAtLogin: on } : { openAtLogin: on }),
    },
    desktopShortcut: windowsLauncher && !explicitConfig ? (on) => windowsDesktopShortcut(windowsLauncher, companionLog, on) : undefined,
    uiLanguage: uiLanguageNow,
    saved: {
      fps: () => { hostLink.fpsSettingsChanged(); },
      hotkey: (key, name) => {
        if (key === 'voice_hotkey') pushToTalk?.hotkeySaved(name);
        hotkeys?.saved(key, name);
        desktop?.hotkeySaved(key, name);
      },
      appearance: applyAppearanceNow,
      language: applyLanguageNow,
      weather: () => weather.saved(),
      touch: () => { hostLink.touchSettingsChanged(); },
      soundOutput: () => { hostLink.soundOutputChanged(); },
      renderLive: (keys) => sendLiveRender(hostLink, readObject(), keys, () => { void renderer.restart(); }, companionLog),
    },
    settingsChanges, settingsChanged: (keys) => {
      settingsKeysChanged(keys);
      if (keys.includes('render_camera_auto_closeup')) camera.closeup.refresh();
    },
    openOnboarding: () => guide.begin(),
    quit: () => app.quit(),
    adjustCamera: () => camera.camera.begin(),
    ...(updatesOn && { updater }),
    endOnboarding: (completed) => guide.end(completed),
    openQuickInput: () => { desktop?.openQuickInput(); },
    openMain: openMainAt,
    unregisteredHotkeys: () => unregisteredHotkeys(hotkeys, desktop?.quickInputFailed ?? null, pushToTalk?.failedHotkey ?? null),
    hotkeyRefusalCodes: (): Record<string, string> => (pushToTalk?.failedCode ? { voice_hotkey: pushToTalk.failedCode } : {}),
    recordHotkey: surface !== 'stack' ? (rightOption, page) => {
      const sender = page && pageContents.get(page);
      const win = sender && !sender.isDestroyed() ? BrowserWindow.fromWebContents(sender) : null;
      return hotkeyRecorder.record(rightOption, win?.webContents ?? mainWindow?.webContents ?? null);
    } : null,
    runtime,
    look: context && (() => context.look(true)),
    lookTarget: context && (() => context.lookTarget()),
    computerUse: control,
    grantGuide: overlays.grant,
    log,
    ...(configError !== null && NO_PARTS),
  };
}

/** What a page has where config.json did not load. */
const NO_PARTS = {
  config: { path: configPath, supportDir: null, devResources: null }, agentd: null, feedSource: null, diag: null, supervisor: null, services: null, avatar: null,
  lookThumbs: null, looks: null, switcher: null, mmdSync: null, placement: null, preview: null, helper: null, dropped: null, turnMarks: null,
  library: null, adjustCamera: null, openQuickInput: null, look: null, lookTarget: null, computerUse: null,
} satisfies Partial<OpsContext>;

function makeServe(): UiServe | null {
  try {
    const packagedPages = bootstrapError === null ? webRoot(RESOURCES, packaged) : null;
    const { root, art } = pagesRoot({ devWeb: DEV_WEB, webSrc: WEB_SRC, packaged: packagedPages, webDist: CONTENTS === null ? WEB_DIST : null,
      uiArt: UI_ART, devResources: config.devResources });
    if (root === null) {
      log(`no web UI: ${bootstrapError !== null ? 'the packaged launch failed' : 'the app has no web-ui component'}; showing the error page`);
      return null;
    }
    const catalog = config.characterCatalog;
    const gameUi = packagedPages === null ? GAME_UI : null;
    return uiServer(root, art, catalog === null ? null : (id, kind) => characterArt(catalog, id, kind), gameUi,
      (id, look) => lookThumbs.bytes(id, look));
  } catch (e) {
    log(`no web UI (${errorText(e)}); showing the error page`);
    return null;
  }
}

const watchDesktopState: Handler<PageSession> = (args, page) => {
  if (!desktop) throw new BridgeFailure('unavailable', i18n.t('appMain:desktop.notReady'));
  return watch('desktop.onState', desktop.stateSource)(args, page);
};

const guide = onboardingWindow({
  configPath,
  ground: () => mainWindowGround(shellPlatform(), appearanceNow().glass), pagePreferences, appearance: applyGuideAppearance,
  served: () => serve !== null,
  workArea: () => screen.getPrimaryDisplay().workAreaSize,
  context: () => (configError === null ? opsContext('onboarding') : null),
  desktopState: watchDesktopState,
  register: (contents, page, guideOps) => pages.set(contents.id, { surface: 'onboarding', page, ops: guideOps }),
  unregister: (id) => pages.delete(id),
  openMain: openMainAt,
  greet: () => void agentdClient.text('POST', '/character/greeting', {}).then((r) => { if (r.status !== 200) log(`ONBOARDING no greeting: ${r.status} ${r.body}`); },
    (e: unknown) => log(`ONBOARDING no greeting: ${errorText(e)}`)),
  activate: supportDir === DEFAULT_SUPPORT_DIR,
  guard: webGuard,
  log, companionLog,
});

function desktopState(): Record<string, unknown> {
  const s = readObject(), r = runtime.snapshot(), id = r.character.current ?? r.avatar.character;
  return {
    hidden: r.visibility.hidden, gpuLoad: r.avatar.gpu_load, tts: r.tts.state, character: id === null ? null : { id, name: characterName(id) },
    freeRoam: !stayInPlace(s),
    framing: s.framing === 'bust' ? 'bust' : 'full',
    quietUntil: observation.quietUntil(), meeting: observation.meeting(), pausedUntil: observation.pausedUntil(),
    showPresence: s.desktop_presence !== false, showHoverHints: s.desktop_hover_hints !== false, ...desktopBubble(s, shellPlatform()),
    characters: config.characters.map((c) => ({ id: c.id, name: c.name })), hotkeys: desktopHotkeys(s, shellPlatform()),
    pips: { voice: pushToTalk?.voice ?? 'off' },
    ...(live && { live: { ...live.status(), voice: collaboration.voiceSelected() === true } }),
    plugins: PLUGIN_IDS.filter((id) => (supervisor.plugins ?? DEFAULT_PLUGINS)[id]),
    playing: play.id, poses: desktopPoses(camera.poses), playback: reports.playback(),
    capture: hostLink.capabilities.includes('capture') === true,
  };
}

function avatarChanged(): void {
  runtime.set({ avatar: { character: shownCharacter() || null, appearance: hostLink.currentAppearance ?? null, scale: hostLink.lastPlacement?.scale ?? 1,
    speaking: hostLink.speaking, gpuLoad: hostLink.lastStats?.gpu_load ?? null } });
}

function runtimeChanged(): void {
  runtime.set({
    processes: { agentd: { state: agentdState, pid: supervisor.pid ?? null }, avatar: { state: rendererState, pid: renderer.pid ?? null } },
    helper: configError !== null ? null : { state: helperState, pid: helper.pid ?? null },
    services: Object.fromEntries([...services].map(([id, service]) => [id, service.view])) as Record<ServiceId, ServiceView>,
    visibility: { hidden: hostLink.hidden },
  });
  menus.refreshIcon();
}

function toggleClickThrough(): void {
  hostLink.clickThroughAll = !hostLink.clickThroughAll;
  companionLog(`CLICK_THROUGH ${hostLink.clickThroughAll ? 'on' : 'off'}`);
  menus.refreshIcon();
}

function setAvatarHidden(hidden: boolean, reason = 'user'): void {
  const wasHidden = hostLink.hidden;
  hostLink.setVisible(!hidden, hidden || !wasHidden);
  hideReason = reason;
  reports.visibility(hidden, reason);
  if (!['capture', 'capture_end'].includes(reason)) watchers?.userSetHidden();
  renderer.setEnabled(!hidden);
  if (hidden) {
    annotations.clear();
    // The service revokes sharing on hide. Drop the window immediately so an outstanding
    // draft_begin reply cannot open the microphone after the character disappears.
    collaboration.show(null, false);
    cardTable?.hidden();
    endLiveFollows();
  }
  syncAttentionDemand();
  // agentd's intake is off while she is hidden.
  if (hidden) attention?.pauseIntake();
  attention?.refresh();
  runtimeChanged();
}

function openMainAt(route: string, activate = true): void {
  if (!activate && mainWindow?.isFocused()) return;
  mainOpener.open(activate, route.replace(/^#/, ''));
}

function notifyCaptureSaved(file: string): void {
  const saved = new Notification({ title: i18n.t('appMain:capture.saved'), body: file });
  saved.on('click', () => shell.showItemInFolder(join(CAPTURE_DIR, file)));
  saved.show();
}

const inbox = new Inbox(agentdClient, log);
inbox.onChange = () => desktop?.inboxChanged();
// agentd keeps 最近消息 and 未读 over its own restarts and drops them at a new launch of the shell.
process.env.AGENTD_SHELL_LAUNCH = randomUUID();
const menus = shellMenus({
  recent: inbox,
  characters: () => configError === null ? config.characters.map((c) => ({ id: c.id, name: c.name })) : null,
  currentCharacter: () => shownCharacter(),
  processes: () => processStatus(configError !== null, agentdState, rendererState, [rendererState, agentdState,
    ...[...services.values()].flatMap((s) => (s.supervised ? [s.state] : []))]),
  link: hostLink, switcher: {
    get busy() { return switcher.held || switcher.busy; },
    async switchOutcome(id) {
      const recovery = await recoverRole(id);
      if (recovery === null) return switcher.switchOutcome(id);
      return recovery.ok ? { kind: 'switched' } : { kind: 'failed', stage: recovery.stage, reason: recovery.reason };
    },
  }, observation, pushToTalk, setHidden: (hidden) => { setAvatarHidden(hidden); },
  desktop: () => desktop, placer: () => placer,
  restartChildren: () => {
    void supervisor.restart();
    restartServices('children');
    void renderer.restart();
  },
  openMain: openMainAt, quit: () => app.quit(),
  notice: (id, title) => desktop?.source.addFailure(id, title),
  setIcon: (file) => tray?.setImage(trayIcon(file)),
});
const updatesOn = CONTENTS !== null && !explicitConfig && typeof AAC_UPDATE_REPO === 'string' && PACKED !== null;
/** A beta build without a saved channel saves its own, or a stable release from the beta feed would move the user to 稳定版. */
const preserveBetaChannel = (channel: UpdateChannel): void => {
  if (channel !== 'beta' || readObject().update_channel !== undefined) return;
  try {
    saveSettings(configPath, { update_channel: 'beta' });
  } catch (e) {
    companionLog(`update_channel not saved: ${errorText(e)}`);
  }
};
if (updatesOn && configError === null) preserveBetaChannel(PACKED_UPDATE_CHANNEL);
const updater = new Updater({
  enabled: updatesOn,
  auto: () => readObject().auto_update_check !== false,
  packed: PACKED?.channel ?? null,
  channel: () => settingsNow(PACKED_UPDATE_CHANNEL).update_channel as UpdateChannel,
  manager: (prerelease, options) => githubManager(AAC_UPDATE_REPO!, prerelease, options),
  preserveChannel: preserveBetaChannel,
  told: { read: () => updateTold(supportDir), write: (version) => saveUpdateTold(supportDir, version) },
  tell: async (version) => {
    const body = { id: UPDATE_MESSAGE, text: i18n.t('appMain:updater.found', { version }) };
    return (await agentdClient.request('POST', '/desktop/inbox/notice', body).catch(() => null))?.status === 200;
  },
  offer: (update) => runtime.set({ update }),
  ask: async (message, detail, buttons) =>
    (await dialog.showMessageBox({ type: 'info', message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true })).response,
  quit: () => app.quit(),
  log: companionLog,
});
const checkUpdates = updatesOn ? () => { void updater.check(true); } : undefined;

/** Kept: Electron takes a notification away once its object is collected. */
let failureNote: Notification | null = null;
let lastFailed = { at: -Infinity, character: '' };
let shownAt = -Infinity;
/** Said once while the same character keeps failing: the app starts her again by itself, at most a minute apart. One that ran
 *  for a minute was up again. */
function tellAvatarFailed(reason: string): void {
  const at = performance.now(), character = childCharacter(config);
  const again = character === lastFailed.character && at - lastFailed.at < 10 * 60_000 && !(shownAt > lastFailed.at && at - shownAt > 60_000);
  lastFailed = { at, character };
  if (again) return;
  failureNote = new Notification({ title: i18n.t('appMain:renderer.failed'), body: reason });
  failureNote.on('click', () => openMainAt('#/character'));
  failureNote.show();
}

function startDesktop(): void {
  if (configError !== null || !serve) return;
  const panelWindows: GroupPorts = {
    options: overlayWindowOptions,
    make: (kind, options) => {
      const win = new BrowserWindow(options);
      makeOverlay(win, kind, macAddon);
      return win;
    },
  };
  desktop = new DesktopAssembly({
    configPath, argv: process.argv,
    makeWindow: (kind) => panelWindows.make(kind, panelWindows.options()),
    group: new PanelGroup(panelWindows),
    url: (route) => `${ORIGIN}/stack.html#${route}`,
    toDip, screens: displayCache(space, screen),
    cursorDip: () => screen.getCursorScreenPoint(),
    mouse: pointer,
    clickThroughAll: () => hostLink.clickThroughAll,
    register: (contents, page, panelOps) => pages.set(contents.id, { surface: 'stack', page, ops: panelOps }),
    unregister: (id) => pages.delete(id),
    baseOps: new Map([...stackOps(), ...dictationOps]),
    request: agentdClient.text.bind(agentdClient),
    lookTarget: async () => {
      if (!context) throw new BridgeFailure('offline', i18n.t('appMain:app.lookUnavailable'));
      return context.lookTarget();
    },
    marks: turnMarks,
    feed: store,
    mouseDowns: presses,
    notifier: new SystemNotifier({ supported: () => Notification.isSupported(), create: (c) => new Notification(c),
      notificationPath: (id) => desktop?.source.notificationPath(id) ?? null, openMain: openMainAt, recent: inbox,
      granted: async () => (await helperStatus({ helper, log }, ['notifications']))?.notifications === 'granted' }),
    sample: () => placer?.anchorSample() ?? { now: performance.now() / 1000, body: null, bodyAt: null, visual: null, placement: null, dragging: false },
    avatarHidden: () => hostLink.hidden,
    frontFullscreen: () => attention?.frontFullscreen ?? false,
    remindersRoute: () => remindersRoute(supervisor.plugins ?? DEFAULT_PLUGINS),
    covers: () => (hostLink.coveredBy ?? []).map((b) => space.rectFromC3(b)),
    reserved: () => collaborationAreas().map(area => area.frame),
    bust: () => {
      const c = (hostLink.lastPipeline?.render as { camera?: { framing?: unknown; face?: unknown } } | undefined)?.camera;
      const face = c?.face;
      return c?.framing === 'bust' && Array.isArray(face) && face.length === 2 && face.every((x) => typeof x === 'number')
        ? { face: face as [number, number] } : null;
    },
    figure: () => `${hostLink.currentCharacter ?? ''}/${hostLink.currentAppearance ?? ''}`,
    hover: () => {
      const at = pointer(), hidden = hostLink.hidden;
      const near = (grow: number) => avatarHovered({
        ...(placer?.hoverSample(at, grow) ?? { hit: false, age: null, dragging: false }), hidden,
        clickThroughAll: hostLink.clickThroughAll, switching: hostLink.characterSwitching,
        buttonsDown: watchers?.buttonsDown ?? false, lastCursorHit: hostLink.lastCursorHit });
      return {
        present: !!hostLink.connected && !hidden && placer?.anchorSample().body != null,
        within: near,
      };
    },
    state: desktopState,
    actions: {
      ...interaction.actions,
      ...(pushToTalk && { talk: (phase: 'start' | 'stop', page: unknown) => pushToTalk.talk(phase, pageContents.get(page as PageSession) ?? null) }),
      collaborate,
      look: () => { void context?.look(); },
      setHidden: (hidden) => { setAvatarHidden(hidden); },
      pauseObservation: async () => { await observation.pause(60); },
      resumeObservation: async () => { await observation.resume(); },
      // 半身 stands on the bottom of her screen again as well.
      resetPosition: () => {
        placer?.resetPosition();
        if (readObject().framing === 'bust') void saveRows({ 'rnd.bustRise': 0 }).then((r) => { if (r.error) log(`bust rise not reset: ${r.error}`); });
      },
      resize: () => { overlays.resize?.begin(); },
      photo: () => { overlays.photo?.begin(); },
      adjustCamera: () => { camera.camera.begin(); },
      quit: () => app.quit(),
      stopPlay: () => play.stop((m) => hostLink.send(m) ?? false, hostLink.capabilities ?? []),
      pose: (id: string | null) => camera.poses.set(id, id !== null && camera.poses.locked),
    },
    playSound: () => playAlert(() => shell.beep()),
    openMain: openMainAt,
    present: (token, side, phase) => hostLink.sendPresent(token, side, phase) ?? false,
    guard: webGuard,
    unread: () => inbox.unread(),
    dockChanged: () => reports.dockChanged(),
    ringOpened: () => void observation.load(),
    systemPaused: () => attention?.systemPaused ?? false,
    idleSeconds: () => powerMonitor.getSystemIdleTime(),
    log: companionLog,
  });
  drops.desktopReady();
  desktop.start();
  desktop.source.onCount = (n) => menus.pendingApprovalsChanged(n);
  desktop.source.onVoiceDownload = () => void pushToTalk?.download();
  if (agentdState.kind === 'running') desktop.agentd(true);
}

ipcMain.on(BRIDGE_BOOT, (e) => {
  const entry = pages.get(e.sender.id);
  e.returnValue = entry ? boot(entry.surface, shellPlatform(), { avatar: configError === null, voice: takesVoice(process.getSystemVersion()) }, i18n.language as UiLanguage,
    !!windowsLauncher && !explicitConfig) : null;
});

ipcMain.handle(FILES_ADOPT, (e, paths: unknown) => {
  const page = filePage(e, pages.get(e.sender.id));
  return page ? adoptPaths(paths, page.picked) : [];
});
ipcMain.handle(FILES_RELEASE, (e, handle: unknown) => {
  if (typeof handle === 'string') filePage(e, pages.get(e.sender.id))?.release(handle);
});
ipcMain.handle(FILES_PASTE, (e, items: unknown) => {
  const page = filePage(e, pages.get(e.sender.id));
  return page && configError === null ? adoptPasted(items, page, join(supportDir, 'pasted')) : [];
});

ipcMain.handle(BRIDGE_INVOKE, (e, message: unknown): Reply | Promise<Reply> => {
  const entry = pages.get(e.sender.id), frame = e.senderFrame;
  if (!entry || !frame) return { ok: false, error: { code: 'forbidden_frame', detail: 'no bridge surface' } };
  const win = BrowserWindow.fromWebContents(e.sender);
  if (win) pageContents.set(entry.page, win.webContents);
  const reply = handle(entry.surface, { mainFrame: frame === e.sender.mainFrame, origin: frame.origin }, message, entry.ops ?? ops, entry.page,
    (op, code) => recordError(supportDir, { component: 'bridge', code: 'op_failed', message: `${op} ${code}`, req: op }));
  void Promise.resolve(reply).then((r) => {
    const record = previewFailureRecord((message as { op?: unknown } | null)?.op, r, currentCharacterOf(switcher, hostLink, launched));
    if (record !== null) recordError(supportDir, record);
  });
  return reply;
});

/** The Mac's app menu. Windows gets none, not
 *  Electron's default menu bar: its page keys are the main window's `pageShortcut`. */
function setAppMenu(): void {
  if (!menuBarKeys()) return Menu.setApplicationMenu(null);
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu({ openMain: openMainAt, quit: () => app.quit(), checkUpdates })));
}

function syncHotkeys(): void {
  if (configError !== null || !readsUser) return;
  const reading = plan().has('reading');
  if (hotkeysReading === reading) return;
  hotkeys?.stop();
  hotkeysReading = reading;
  hotkeys = shellHotkeys({
    shortcut: { register: (accelerator, pressed) => globalShortcut.register(accelerator, pressed),
      unregister: (accelerator) => globalShortcut.unregister(accelerator) },
    settings: readObject, context: reading ? context : null,
    avatarHidden: () => hostLink.hidden, setHidden: (hidden, reason) => { setAvatarHidden(hidden, reason); },
    quickInput: () => desktop && ((first) => desktop!.openQuickInput(first)),
    toggleClickThrough,
    commandRing: () => desktop,
    talk: () => (pushToTalk ? pushToTalk.tap() : companionLog('VOICE tap no_push_to_talk')),
    log: companionLog,
  });
  hotkeys?.talk(agentdState.kind === 'running' && plan().has('pushToTalk') && pushToTalk !== null);
}

let childrenStopped = false;
let stopping = false;
let devReloader: { stop(): void } | null = null;
// The renderer (C3 quit first), then agentd; the platform helper last. A stop that fails holds up neither the others nor the quit.
app.on('will-quit', (e) => {
  if (childrenStopped) return;
  if (stopping) {
    e.preventDefault();
    return;
  }
  const stop = async (what: string, f: () => Promise<unknown> | undefined): Promise<void> => {
    try {
      await f();
    } catch (err) {
      companionLog(`quit: ${what} stop failed: ${errorText(err)}`);
    }
  };
  flushErrors();
  hotkeyRecorder.cancel();
  for (const part of [updater, store, forwarding, diagStream, desktop, hotkeys, camera, weather, overlays, titleOverlay, placer, watchers, recorders, context]) part?.stop();
  live?.agentd(false);
  endLiveFollows();
  media.dispose();
  const controlStopped = stop('computer control', () => control?.stop());
  looks.stop();
  devReloader?.stop();
  stopCharacterTools();
  const dropMmd = () => stop('mmd scans', async () => dropMmdScans(supportDir));
  // After the renderer and agentd: Windows refuses to delete a clip the renderer still has open.
  const dropClips = () => stop('generated clips', async () => rmSync(generatedClipDir(supportDir), { recursive: true, force: true }));
  e.preventDefault();
  stopping = true;
  // Stop active CLI tools in parallel with child shutdown, then clear scan files once no tool holds them open.
  const toolsStopped = stop('tools', () => stopRunningTools());
  void (async () => {
    await stop('renderer', () => renderer.stop());
    hostLink.stop();
    await stop('agentd', () => supervisor.stop());
    await toolsStopped;
    await dropMmd();
    await dropClips();
    await Promise.all([...services].map(([id, s]) => stop(`service ${id}`, () => s.stop())));
    await controlStopped;
    await stop('helper', () => helper.stop());
    await flushLogs();
    childrenStopped = true;
    app.quit();
  })();
});

void app.whenReady().then(async () => {
  dropOldPasted(supportDir);
  setInterval(() => dropOldPasted(supportDir), 24 * 3600_000);
  try {
    dropMmdScans(supportDir);
  } catch (e) {
    log(`mmd scans not deleted: ${errorText(e)}`);
  }
  setNotificationId(app);
  // Before the helper starts, which reads whether this id's notifications are allowed.
  if (!explicitConfig && portableWindowsCopy(process.execPath, shellPlatform())) {
    await registerNotifications({ id: IDS.appId, name: app.getName(), icon: join(RESOURCES, 'AppIcon.png'), registry: regExe(), log });
  }
  hideFromDock(app);
  // SIGTERM and SIGINT quit as the tray's 退出 does (`will-quit` stops the renderer, agentd and the helper), on every signal.
  // Electron installs its handlers once the app is ready; they quit once and then restore the default action, so a second
  // signal while the children stop would kill the main process and leave them running.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => app.quit());
  // The quit waits for every window to close; a panel it closed would come back with the next presence and hold it forever.
  app.on('before-quit', () => desktop?.stop());
  powerMonitor.on('lock-screen', () => attention?.setSystemLock(true));
  powerMonitor.on('unlock-screen', () => attention?.setSystemLock(false));
  powerMonitor.on('suspend', () => {
    attention?.setSystemSleep(true);
  });
  powerMonitor.on('resume', () => {
    attention?.setSystemSleep(false);
    void observation.load();
    void supervisor.followProxy();
  });
  setAppMenu();
  runtimeChanged();
  if (configError === null) {
    for (const service of services.values()) service.start();
    supervisor.start();
    helper.start();
    // The placer asks every tick; config.json is read at most four times a second.
    const stay = { on: false, at: -Infinity };
    const p = placer = new AvatarPlacer({
      link: hostLink, supportDir, space: c3Space(screen, screenKeys),
      stayInPlace: () => {
        const now = Date.now();
        if (now - stay.at >= 250) Object.assign(stay, { on: stayInPlace(peekObject()), at: now });
        return stay.on;
      },
      keyIdle: readKeyIdle,
      // Electron has no occlusion state: a covered main window still counts as shown.
      mainWindow: () => (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()
        ? space.fromDip(mainWindow.getBounds()) : null),
      keepClearSources: () => [...collaborationAreas(), ...watchers?.keepClear((r) => space.rectFromC3(r)) ?? []],
      unitAt,
      log: hostlinkLog,
    });
    p.start();
    overlays.start({ placer: p, avatar: hostLink, captureDir: CAPTURE_DIR, captureSaved: notifyCaptureSaved, live: () => live, helper, agentd: agentdClient, log: companionLog });
    const screensChanged = (layout = true) => {
      void screenKeys.read();
      if (layout) {
        live?.withdraw('display_layout_changed');
        endLiveFollows();
      }
      cardTable?.screensChanged();
    };
    screen.on('display-added', () => screensChanged());
    screen.on('display-removed', () => screensChanged());
    // A Dock or menu bar that shows or hides changes only the work area: the displays being shared stay as they were.
    screen.on('display-metrics-changed', (_e, display, changed) => {
      log(`display ${display.id} metrics changed: ${changed.join(',')}`);
      screensChanged(changed.some(m => m !== 'workArea'));
    });
  }
  if (configError === null) await hostLink.start();
  // Only her launch waits for the display keys, and only with a saved place for them to find again.
  void (async () => {
    if (placer?.launchPlacement(childCharacter(config)) != null && !(await screenKeys.ready(3000, space.screens().map((s) => space.rectToHelper(s.frame)), () => placer?.placeAgain()))) {
      appendLog(supportDir, 'placement', 'PLACEMENT no display keys from the helper in 3 s: the launch takes no place per display');
    }
    if (configError === null) renderer.start();
  })();
  serve = makeServe();
  if (DEV_WEB !== null) log(`DEV_WEB pages from ${DEV_WEB}`);
  else if (process.argv.includes(DEV_WEB_FLAG)) log(`DEV_WEB ignored: ${CONTENTS !== null ? 'a packaged app' : 'not a loopback http origin'}`);
  protocol.handle(SCHEME, async (request) => {
    const dev = DEV_WEB === null ? null : await devWebResponse(DEV_WEB, request, (url, init) => net.fetch(url, init), log,
      (html) => serve?.mark(html) ?? html);
    if (dev) return dev;
    return serve ? serve(request.url) : new Response(null, { status: 404 });
  });
  startDesktop();
  if (configError === null && serve && grantPrompts()) overlays.startGrant(helper, log);
  syncHotkeys();
  mainCtx = opsContext('main');
  ops = new Map([...registry(mainCtx), ['desktop.onState', watchDesktopState], ...dictationOps,
    ['desktop.action', mainDesktopAction(configError === null ? (op) => collaborate(op) : undefined)]]);
  devReloader = devReload({
    devResources: config.devResources,
    reloadWeb: () => {
      serve = makeServe();
      for (const [id, p] of pages) if (p.surface !== 'onboarding') webContents.fromId(id)?.reload();
    },
    restartBackend: () => { void supervisor.restart(); },
    log: companionLog,
  });
  store.subscribe(looksCommands({ looks, link: hostLink, post: (path, body) => agentdClient.request('POST', path, body), log: companionLog }));
  const table = cardTable = new CardTable({ link: hostLink, overlay: () => overlays.cards,
    character: () => shownCharacter(),
    props: propsFile,
    fromC3: (b) => space.rectFromC3(b),
    post: (path, body) => agentdClient.request('POST', path, body), get: (path) => agentdClient.json('GET', path),
    log: companionLog, notify: (text) => desktop?.notice(text) });
  store.subscribe(table.feed);
  store.onReload(() => void table.reload());
  store.subscribe((e) => inbox.receive(e));
  tray = new Tray(trayIcon(iconFile('normal', 0, themedTrayIcon())));
  tray.setToolTip(statusTitle(supportDir, DEFAULT_SUPPORT_DIR));
  // Windows has no title beside the icon; the tooltip (statusTitle) says 测试 there.
  setTrayTitle(tray, () => (configError === null && supportDir !== DEFAULT_SUPPORT_DIR ? i18n.t('appCommon:test') : ''));
  // No context menu on Windows either: with one set Electron shows it itself on a right click.
  const click = (right: boolean, bounds: Rectangle) => {
    trayClick(right, bounds, {
      desktop, toPlacement: (b) => space.fromDip(b),
      popUpMenu: () => tray?.popUpContextMenu(Menu.buildFromTemplate(trayContextMenu(shellPlatform(),
        { ...menus.state(), devMode: savedDevMode(supportDir) ?? CONTENTS === null }, { ...menus.ports(), checkUpdates }))),
      log: companionLog,
    });
  };
  tray.on('click', (_e, bounds) => click(false, bounds));
  tray.on('right-click', (_e, bounds) => click(true, bounds));
  if (themedTrayIcon()) nativeTheme.on('updated', () => menus.refreshIcon());
  menus.refreshIcon();
  // The theme before any window opens; the main window's glass again when the system's reduce transparency changes.
  applyAppearanceNow();
  nativeTheme.on('updated', applyAppearanceNow);
  let reducedMotion = systemPreferences.getAnimationSettings().prefersReducedMotion;
  const reducedMotionChanged = () => {
    const now = systemPreferences.getAnimationSettings().prefersReducedMotion;
    if (now === reducedMotion) return;
    reducedMotion = now;
    reports.dockChanged();
  };
  nativeTheme.on('updated', reducedMotionChanged);
  onAccessibilityDisplayChange(systemPreferences, reducedMotionChanged);
  // The main window only for a config error or an empty roster; a first run gets the guide.
  const start = startupWindow({ configError: configError !== null, characters: blockedStartup === null ? config.characters.length : 0,
    onboardingDone: configError === null && !guide.firstRun() });
  // A config error takes the front, an empty roster does not.
  if (start.open === 'main') openMainAt(start.route, configError !== null);
  else if (start.open === 'onboarding') guide.begin();
  void startupCheck.then((damaged) => {
    if (damaged === null) return;
    companionLog(`character ${damaged} unavailable at startup`);
    if (blockedStartup !== null || currentCharacterOf(switcher, hostLink, launched) !== damaged) return;
    blockedStartup = damaged;
    launched = '';
    switcher.emptied();
    void renderer.restart();
    void supervisor.restart();
    if (start.open === 'none') openMainAt('/character');
  });
  started();
  updater.start();
  // A test run records what came up, then quits as the tray's 退出 does.
  const quitAfter = quitAfterFromArgs(process.argv);
  if (quitAfter !== null) {
    setTimeout(() => {
      log(`QUIT_AFTER ${quitAfter}s main_window=${mainWindow?.isVisible() ? 'shown' : 'not shown'} url=${mainWindow?.webContents.getURL() ?? ''} tray=${tray !== null}`);
      app.quit();
    }, quitAfter * 1000);
  }
});
