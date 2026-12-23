// Electron main process: serves web/dist (from the repo with `--dev-web-server`, the vite dev server's pages) at
// agentic-complex-ui://app/, opens the main window, keeps a tray icon.
import {
  app, BrowserWindow, clipboard, ClipboardItem, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, systemPreferences, net, Notification, powerMonitor, protocol, screen,
  session, shell, Tray, webContents,
  type NativeImage, type Rectangle, type WebContents,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import routes from '../../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { appearanceOf, applyAppearance, glassSupported, mainWindowGround } from '../common/appearance.ts';
import { type ChildState, firstVoiceLaunch } from '../common/agentd.ts';
import { boot, BridgeFailure, handle, type Handler, type Reply, type Surface } from '../common/bridge.ts';
import { BRIDGE_BOOT, BRIDGE_INVOKE, FILES_ADOPT, FILES_PASTE, FILES_RELEASE, LANGUAGE_CHANNEL } from '../common/channels.ts';
import { i18n, setCharacterGender } from '../common/i18n.ts';
import { type ActionPlayed, type Box, boxContains, type UserFps } from '../common/c3.ts';
import { DesktopPlay, mainDesktopAction } from '../common/desktop-action.ts';
import { avatarHovered } from '../common/desktop-hover.ts';
import { sessionsRoute } from '../common/stack-cards.ts';
import { AVATAR_STAGE_TITLES } from '../common/stack-source.ts';
import type { KeepClearRect } from '../common/keepclear.ts';
import type { Annotation } from '../common/annotations.ts';
import type { Point } from '../common/placement.ts';
import type { RawWindow } from '../common/surfaces.ts';
import { rendererPreflight } from '../common/components.ts';
import {
  componentStoreDir, type Config, IDS, launchCharacter, startupCharacter, statusTitle,
} from '../common/config.ts';
import { FeedSource, SharedSource } from '../common/feed.ts';
import { Inbox, processStatus } from '../common/menus.ts';
import { hookCommand } from '../common/onboarding.ts';
import { configStore } from './config-store.ts';
import { PageSession, pageSessionFor } from '../common/page.ts';
import { DEFAULT_PLUGINS, PLUGIN_IDS, shellPlan, type Subsystem } from '../common/plugins.ts';
import { PushSource } from '../common/push.ts';
import { allowsOCR, contextPolicy } from '../common/screen-context.ts';
import { DEV_WEB_FLAG, devWebServer } from '../common/dev-web.ts';
import { type LookWindow, PushToTalk, replyLocale, voiceFrontWindow } from '../common/push-to-talk.ts';
import { afterSeconds, sleep } from '../common/sleep.ts';
import { startupWindow } from '../common/startup.ts';
import { TurnMarks } from '../common/turn-marks.ts';
import { agentdTts, diagTts, diagVoicePids, RuntimeCoordinator, runtimeJson, type VoicePids } from '../common/runtime.ts';
import { current, desktopBubble, desktopHotkeys, settingValues, stayInPlace } from '../common/settings.ts';
import { type CharacterHold, CharacterSwitch } from '../common/switch.ts';
import { ORIGIN, SCHEME } from '../common/ui.ts';
import { AvatarVisibility } from '../common/visibility-reason.ts';
import { AgentdClient, FeedClient } from './agentd/client.ts';
import { agentdForwarding } from './agentd/forward.ts';
import { AgentStore } from './agentd/store.ts';
import { AgentdSupervisor } from './agentd/supervisor.ts';
import { annotationFeed, AnnotationOverlayWindow, type GoneReason } from './annotation-overlay.ts';
import { CardsOverlayWindow } from './cards-overlay.ts';
import { AxWatchMux } from './attention/ax-watch.ts';
import { BlacklistFile } from './attention/blacklist.ts';
import { shellAttention } from './attention/shell.ts';
import { shellRecorders, shellWatchers, surfaceLinkOptions } from './attention/watchers.ts';
import { CameraOverlayWindow } from './camera/overlay.ts';
import { PhotoOverlayWindow } from './camera/photo-overlay.ts';
import { GrantGuide, settingsWindowFrom } from './grant/guide.ts';
import { desktopPoses, wheelPose } from './camera/pose.ts';
import { CAMERA_OFFERS, shellCamera } from './camera/shell.ts';
import { looksCommands } from './commands/looks.ts';
import { CardTable, propsPackage } from './commands/table.ts';
import { composedConfig, type Composition, prepareComponents } from './components.ts';
import {
  configPathFromArgs, DEFAULT_AGENTD_STATE_DIR, DEFAULT_SUPPORT_DIR, loadConfig, quitAfterFromArgs, supportDirOf,
} from './config.ts';
import { agentdPost, lookReceipt, shellContext } from './context/shell.ts';
import { FrameHub, focusClear, withoutOwnWindows } from './stream/frames.ts';
import { HelperDisplays } from './stream/helper-displays.ts';
import { cursorScreen, displays, ScreenReader } from './stream/media.ts';
import { collaborationEntry, type Scope } from './stream/entry.ts';
import { CollaborationPanel } from './stream/panel.ts';
import { LiveStream } from './stream/live.ts';
import { matchPage, measurePage } from './stream/page-surface.ts';
import { shellControl } from './control/shell.ts';
import { HOST_KEYS, regExe, removeHostKeysSync, syncBrowserHost } from './browser-host.ts';
import { DesktopAssembly } from './desktop/assembly.ts';
import { type GroupPorts, PanelGroup } from './desktop/group.ts';
import { trayClick, trayClickOf } from './desktop/tray.ts';
import { devReload } from './dev-reload.ts';
import { devWebResponse } from './dev-web.ts';
import { DropHandover, opsDance } from './handover/drop.ts';
import { shellWindowHandover } from './handover/window.ts';
import { HotkeyRecorder } from './hotkeys/record.ts';
import { type ShellHotkeys, shellHotkeys, unregisteredHotkeys } from './hotkeys/shell.ts';
import { interactionShell } from './interaction/shell.ts';
import { appendLog, flushErrors, flushLogs, logPath, recordError } from './log.ts';
import { closesOnceGone, hideOnClose, mainWindowOpener, mainWindowSize, reloadOnceGone } from './main-window.ts';
import { appMenu, closeShortcut, pageShortcut } from './menus/app.ts';
import { SettingsChanges } from './menus/items.ts';
import { type IconBitmap, iconBitmap, squareIcon } from './menus/icon.ts';
import { shellMenus } from './menus/shell.ts';
import { trayContextMenu } from './menus/tray.ts';
import { SystemNotifier } from './notify/system.ts';
import { greetOnDesktop, onboardingWindow, type OnboardingDestination, playToEnd } from './onboarding/window.ts';
import { adoptPasted, adoptPaths, dropOldPasted, filePage, SCOPE_FILE_TYPES } from './ops/adopt.ts';
import { closeEndedApproval } from './ops/agentd.ts';
import { bundleBuild } from './ops/app.ts';
import { processUsageReader, resendOverrides } from './ops/avatar.ts';
import { catalogGender, characterArt, danceOn, dropMmdScans, endLiveFollows, importMotion, shellMmdSync, stopTools as stopCharacterTools } from './ops/character.ts';
import { generatedClipDir } from './ops/preview.ts';
import { reloadAvatar } from './ops/holding.ts';
import { watch } from './ops/events.ts';
import { markSeen, seenIn } from './ops/guide.ts';
import { type OpsContext, registry } from './ops/index.ts';
import { newGuide } from './ops/onboarding.ts';
import { ObservationControl } from './ops/observation.ts';
import { helperStatus, readGrant } from './ops/permissions.ts';
import { saveSettings } from './ops/settings.ts';
import { coalescedRestart, ProcessHistory, processState } from './ops/supervisor.ts';
import { activeToolCount, runAgentdTool, stopTools as stopRunningTools } from './ops/tools.ts';
import type { HelperOp } from '../common/ops.generated.ts';
import { HelperSupervisor } from './helper/supervisor.ts';
import { WorkspaceWatch } from './helper/workspace.ts';
import {
  nodePorts, type PackagedLaunch, packagedConfigPath, packagedContents, preparePackaged, type PreparingView, webRoot,
} from './packaged.ts';
import { AvatarPlacer } from './placement/controller.ts';
import { ResizeOverlayWindow } from './placement/resize-overlay.ts';
import { lastCharacter, nextTraceEpoch, savedDisplayKeys, saveLastCharacter } from './placement/store.ts';
import {
  c3Dip, c3Space, c3Transport, captureBounds, displayKeys, grantPrompts, helperExecutable, hideFromDock, makeOverlay, osName, overlayOptions, playAlert, previewAddon, protectOverlays, pythonFlags, raiseOverlays, type Overlay,
  chromiumSwitches, fileFilter, filesOrFolderProperties, forgetLoginItem, helperYFor, insertPageChrome, menuBarKeys, onAccessibilityDisplayChange, openAtLogin,
  pageWindowOptions, picturesFolder, preparingWindowOptions, privacyListsTakeDrops, helperSharesDisplays, rendererExcludesCapture, setNotificationId, setTrayTitle, shellPlatform, singletonLockHeld, themedTrayIcon, trayImage,
  watchForeground,
} from './platform/index.ts';
import { browserHostPlaces } from './platform/browser.ts';
import { displayCache, placementScale } from './platform/screens.ts';
import { PreviewController, previewFailureRecord } from './preview/controller.ts';
import { loadMotionLibrary } from './preview/library.ts';
import { activeDevice, PipeTransport } from './preview/pipe.ts';
import { macTransport, type PreviewAddon, WindowPreview } from './preview/window.ts';
import { CAPTURE_OFFERS, linkAvatarHost, MOTION_OFFERS } from './renderer/avatar-host.ts';
import { LookThumbs } from './renderer/look-thumbs.ts';
import { HostLink, hostPipePath, hostSocketPath, previewPipePath } from './renderer/link.ts';
import { AvatarLooks, linkSwitchPorts, rememberedLooks } from './renderer/looks.ts';
import { rendererReports } from './renderer/reports.ts';
import { sendLiveRender } from './renderer/saved.ts';
import { WeatherDriver } from './renderer/weather.ts';
import { type Loading, lookArguments, RendererSupervisor } from './renderer/supervisor.ts';
import { activateRoleFromEmpty, blockedStartupRole, verifyStartupRole } from './role-recovery.ts';
import { catalogPackage, UnloadablePackages } from './renderer/unloadable.ts';
import { diskFreeBytes, singleInstance } from './single-instance.ts';
import { TitleOverlay, titleNames, titleScreen } from './title/overlay.ts';
import { ServiceSupervisor } from './services/supervisor.ts';
import { uiServer, type UiServe } from './ui-scheme.ts';
import { githubManager, packedChannel, type UpdateChannel, Updater } from './updater.ts';
import { velopackStartup } from './velopack.ts';
import { installedWindowsLauncher, windowsDesktopShortcut } from './platform/windows-installation.ts';
import { portableWindowsCopy, registerNotifications } from './platform/windows-notifications.ts';
import { guardWebContents, type WebGuardPorts } from './web-guard.ts';
import { currentCharacterOf, handleNudge, handleSettingsChanged, postAnnotation, pagesRoot, savedDevModeReader } from './wiring.ts';
import { uiLanguage, type UiLanguage } from '../../../../protocol/i18n/language.mts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import { SERVICE_IDS, type ServiceId } from '../../../../protocol/ui-bridge/shell.mts';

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
const PACKED_CHANNEL = packedChannel(dirname(process.execPath));
/** 更新渠道 while none is saved. */
const PACKED_UPDATE_CHANNEL: UpdateChannel = PACKED_CHANNEL?.endsWith('-beta') ? 'beta' : 'stable';
const propsFile = () => propsPackage({ contents: CONTENTS, resources: RESOURCES, repo: resolve(import.meta.dirname, '../../..'), env: process.env });
const after = (ms: number, fn: () => void) => afterSeconds(ms / 1000, fn);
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
const savedDevMode = savedDevModeReader({
  pages: () => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.session === session.defaultSession && w.getURL().startsWith(`${ORIGIN}/`)),
  wait: sleep,
  packaged: CONTENTS !== null,
  log: companionLog,
});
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
      const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      reloadOnceGone(win, url, (line) => companionLog(`preparing window ${line}`));
      // Rejected when the window closes before the page loads.
      win.loadURL(url).catch(() => {});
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
  // The seed tools write the library under the instance lock: a quit asked for meanwhile waits until they are done.
  let held = false;
  const holdQuit = (e: { preventDefault(): void }) => {
    held = true;
    e.preventDefault();
  };
  app.on('before-quit', holdQuit);
  try {
    packaged = await preparePackaged({ resources: RESOURCES, supportBase: SUPPORT_BASE, agentdStateDir: DEFAULT_AGENTD_STATE_DIR, platform: shellPlatform() },
      nodePorts, preparingWindow());
  } catch (e) {
    bootstrapError = e;
  } finally {
    app.off('before-quit', holdQuit);
  }
  const setAside = packaged?.configSetAside ?? null;
  if (setAside !== null) {
    void dialog.showMessageBox({ type: 'warning', message: i18n.t('appMain:configReset.title'), detail: i18n.t('appMain:configReset.detail'),
      buttons: [i18n.t('appMain:dialog.ok'), i18n.t('appMain:configReset.show')], defaultId: 0, cancelId: 0, noLink: true })
      .then(({ response }) => { if (response === 1) shell.showItemInFolder(setAside); });
  }
  // will-quit has no handler yet to stop children: start-up ends here, before it starts any.
  if (held) {
    app.quit();
    await new Promise<never>(() => {});
  }
}
let composition: Composition | null = packaged?.composition ?? null;
function recompose(c: Config): Config {
  if (packaged === null) return c;
  const platform = shellPlatform();
  try {
    composition = prepareComponents({ resources: RESOURCES, platform, store: componentStoreDir(c.agentdStateDir, platform), log: companionLog });
  } catch (e) {
    companionLog(`components not resolved again: ${errorText(e)}`);
    return c;
  }
  return composedConfig(c, composition);
}
const runtime = new RuntimeCoordinator(Date.now);
const runtimeEvents = new PushSource('runtime');
runtime.observe((s) => runtimeEvents.send(runtimeJson(s)));
let blockedStartup: string | null = null;
let startupCheck: Promise<string | null> = Promise.resolve(null);
let activatingRendererRole: string | null = null;
let activatingAgentdRole: string | null = null;

const startupTool = (c: Config) => (args: string[]) =>
  runAgentdTool(c.python, PYTHON_FLAGS, c.agentdDir, 'character_tool.py', args, undefined, AbortSignal.timeout(20_000));

function childCharacter(c: Config): string {
  return blockedStartup === null ? launchCharacter(c, lastCharacter(c.supportDir)) : '';
}

const config = ((): Config | null => {
  try {
    if (bootstrapError !== null) throw bootstrapError;
    const loaded = loadConfig(configPath), selected = startupCharacter(loaded, lastCharacter(supportDir));
    if (loaded.damagedCharacters?.includes(selected)) blockedStartup = selected;
    startupCheck = blockedStartupRole(loaded, selected, startupTool(loaded), companionLog);
    return loaded;
  } catch (e) {
    companionLog(`ERROR config ${errorText(e)}`);
    runtime.send({ kind: 'configError', error: errorText(e) });
    return null;
  }
})();
let agentdState: ChildState = { kind: 'stopped' };
/** connections.tts.processes of the current agentd run's latest /diag/state read; null before one. */
let voicePids: VoicePids | null = null;
let helperState: ChildState = { kind: 'stopped' };
let rendererState: ChildState = (config && rendererPreflight(config)) ?? { kind: 'stopped' };
let launched = config ? childCharacter(config) : '';

const transport = c3Transport();
const runtimePath = config ? join(config.agentdStateDir, 'ui-runtime.json') : null;
const agentdClient = runtimePath === null ? null : new AgentdClient(runtimePath);
const forwarding = agentdClient && agentdForwarding({
  epoch: Date.now(), post: agentdPost(agentdClient), log: hostlinkLog, agentdRunning: () => agentdState.kind === 'running',
});
const turnMarks = forwarding && new TurnMarks(forwarding.mark);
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
  return r ? space.rectToC3(r) : hostLink?.avatarBodyBox ?? null;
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
/** The ports of the overlay with page `name`, with `own` over the ones every overlay takes. */
function stackOverlay<T extends object>(name: Parameters<typeof overlayOps>[0], level: Overlay, own: T) {
  return Object.assign({
    url: `${ORIGIN}/stack.html#/${name}`, makeWindow: () => overlayWindow(level), toDip, fromC3: space.rectFromC3, screens: space.screens,
    cursor: () => screen.getCursorScreenPoint(), figure: avatarFigure,
    register: (contents: WebContents, page: PageSession, overlayPageOps: ReadonlyMap<string, Handler<PageSession>>) => {
      pages.set(contents.id, { surface: 'stack', page, ops: overlayPageOps });
    },
    unregister: (id: number) => { pages.delete(id); },
    get baseOps() { return overlayOps(name); },
  }, own);
}
const surfaceOptions = surfaceLinkOptions(process.argv, (e) => watchers?.track(e));
const reports = config && agentdClient !== null ? rendererReports({
  agentd: agentdClient, agentdRunning: () => agentdState.kind === 'running', settings: readObject,
  dockOpen: () => desktop?.holdsWalks ?? false, reducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
  log: hostlinkLog,
  companionLog,
  stroke: (token) => desktop?.stroke(token),
  playbackChanged: () => desktop?.pushState(),
  capabilitiesDelivered: () => forwarding?.bodyStateAgain(),
}) : null;
const drops = config && new DropHandover({
  desktop: () => desktop && { addDrop: (items, truncated) => desktop!.source.addDrop(items, truncated), notice: (text) => desktop!.notice(text) },
  importMotion: (files) => importMotion(mainCtx!, async () => files),
  dance: (paths) => opsDance(mainCtx!, openMainAt)(paths),
});
const hostLink = config && new HostLink({
  path: transport === 'pipe' ? hostPipePath(supportDir) : hostSocketPath(supportDir, process.getuid?.() ?? 0),
  transport, pid: process.pid, build: { version: app.getVersion(), git: (typeof AAC_BUILD_GIT === 'string' && AAC_BUILD_GIT) || 'unknown' },
  defaultCharacter: () => activatingRendererRole ?? (childCharacter(config) || null),
  cursor: c3Pointer,
  // Annotated: `watchers` is made from this link, so its type cannot come from here.
  buttonsDown: (): boolean => watchers?.buttonsDown ?? false,
  traceEpoch: () => nextTraceEpoch(supportDir),
  recordError: (e) => recordError(supportDir, e),
  onAvatarShown: raiseOverlays,
  ...(forwarding && { onTrace: forwarding.onTrace, onBehaviorReceipt: forwarding.onBehaviorReceipt, onMotionState: forwarding.onMotionState,
    onUnitState: forwarding.onUnitState,
    onBodyState: forwarding.onBodyState, onBodyAction: forwarding.onBodyAction,
    onUserPlay: forwarding.onUserPlay, onMotionRequest: forwarding.onMotionRequest, onReaction: forwarding.onReaction, onDragBegin: forwarding.onDragBegin }),
  ...reports?.options,
  onClick: (e) => interaction?.click(e),
  onRightDrag: (e) => interaction?.rightDrag(e),
  onMoving: (on) => desktop?.setMoving(on),
  onDrop: (d) => drops?.drop(d),
  onDragRelease: (at, excludedPids) => windowHandover?.(at, excludedPids),
  onPoseState: (s) => camera?.poses.state(s), onCameraGesture: (g) => camera?.camera.gesture(g),
  onPresentationState: (s) => weather?.state(s),
  fps: () => {
    const s = settingsNow();
    return { userFps: Number(s.render_fps) as UserFps, batteryLow: s.battery_low_fps as boolean };
  },
  log: hostlinkLog,
  remembered: config ? rememberedLooks(supportDir, configPath) : undefined,
  ...surfaceOptions,
  offers: [...(surfaceOptions.offers ?? []), ...MOTION_OFFERS, ...CAPTURE_OFFERS, ...CAMERA_OFFERS, 'live_pose', 'room_switch', 'capture_looks'],
});
if (reports) hostLink?.on(reports.linkEvent);
if (forwarding) hostLink?.on((e) => { if (e.kind === 'lost') forwarding.linkLost(); });
if (config && hostLink) hostLink.on((e) => resendOverrides(hostLink, configPath, e, hostlinkLog));
const looks = config && hostLink && new AvatarLooks({ link: hostLink, supportDir, configPath,
  log: companionLog });
looks?.start();
const lookThumbs = config && hostLink && new LookThumbs({ dir: join(supportDir, 'look-thumbs'), link: hostLink,
  log: companionLog });
const weather = config && hostLink && new WeatherDriver({ link: hostLink,
  settings: readObject,
  log: hostlinkLog });
let cameraOverlay: CameraOverlayWindow | null = null;
const camera = config && hostLink && shellCamera({ link: hostLink, configPath, avatarPid: () => renderer?.pid,
  save: (values) => saveSettings(configPath, values), settingsChanged: (keys) => settingsChanges.changed(keys),
  restartAvatar: () => { void renderer?.restart(); },
  figure: avatarFigure,
  overlay: (target) => cameraOverlay = new CameraOverlayWindow(stackOverlay('camera', 'camera', { presses, camera: target })),
  log: companionLog });
const play = new DesktopPlay();
hostLink?.on((e) => {
  const changed = e.kind === 'lost' ? play.lost() : e.kind === 'message' && e.message.type === 'action_played' && play.played(e.message as ActionPlayed);
  if (changed || e.kind === 'hello' || e.kind === 'lost') desktop?.pushState();
});
let placer: AvatarPlacer | null = null;
// The overlays' windows, kept to end them at quit.
let resizeOverlay: ResizeOverlayWindow | null = null;
let photoOverlay: PhotoOverlayWindow | null = null;
let annotationOverlay: AnnotationOverlayWindow | null = null;
let cardsOverlay: CardsOverlayWindow | null = null;
let grantGuide: GrantGuide | null = null;
let cardTable: CardTable | null = null;
const annotations = annotationFeed({ hidden: () => hostLink?.hidden === true, overlay: () => annotationOverlay,
  point: (ids) => watchers?.point(ids), log: companionLog });
const renderer = config && new RendererSupervisor({
  config, reload: () => loadConfig(configPath), settings: readObject, state: () => configStore.read(join(supportDir, 'state.json')) ?? {},
  character: () => activatingRendererRole ?? childCharacter(config),
  placement: (character) => placer?.launchPlacement(character) ?? null, link: hostLink,
  captureDir: CAPTURE_DIR, platform: shellPlatform(), previewRendezvous: () => addon?.rendezvous() ?? undefined, props: propsFile,
  onStatus: (state) => {
    rendererState = state;
    syncAttentionDemand();
    runtimeChanged();
  },
  onLoading: (loading) => showAvatarLoading(loading),
});
hostLink?.on((e) => { if (e.kind === 'watchdog' && e.pid === renderer?.pid) renderer.kill(e.reason); });
const services = config && new Map(SERVICE_IDS.map((id) => [id, new ServiceSupervisor({
  id, config, watcherScript: WATCHER, pythonFlags: PYTHON_FLAGS,
  onStatus: () => runtimeChanged(),
})]));
/** 重启后台, 重启子进程 and a saved record start the services (all, or `only`) again with config.json read again; a
 *  settings save (`changed`) only those config.json changed. */
function restartServices(what: string, only?: ServiceId | 'changed'): void {
  if (!services) return;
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
const supervisor = config && new AgentdSupervisor({
  config, reload: () => recompose(loadConfig(configPath)), launcherScript: config.agentdLauncher ?? LAUNCHER, pythonFlags: PYTHON_FLAGS,
  ...(packaged?.composition.hostRequires.C6 !== undefined && { c6Contract: packaged.composition.hostRequires.C6 }),
  ...(CONTENTS !== null && typeof AAC_UPDATE_REPO === 'string'
    && { componentIndex: `${AAC_UPDATE_REPO}/releases/latest/download/components-index.json` }),
  character: (c) => activatingAgentdRole ?? childCharacter(c),
  privacyConfigPath: configPath, uiLanguage: uiLanguageNow, resolveProxy: (url) => session.defaultSession.resolveProxy(url), onStatus: (state) => {
    agentdState = state;
    voicePids = null;
    runtimeChanged();
    // Before agentd first runs there is no ui-runtime.json; connecting earlier only grows the reconnect backoff.
    if (state.kind === 'running') {
      setAppMenu();
      // A `--config` run may point the browsers at itself (its pages need them) and never removes the installed app's registration.
      if (!explicitConfig || supervisor!.plugins.screen_awareness) void syncBrowserHost(supervisor!.plugins.screen_awareness, { supportDir, agentdStateDir: config.agentdStateDir,
        python: config.python, pythonFlags: PYTHON_FLAGS, script: resolve(config.agentdDir, '..', 'browser', 'native_host.py'),
        ...browserHostPlaces(), platform: shellPlatform(), log: companionLog });
      store?.start();
      void seedTts(state);
      renderer?.startIfStopped();
      const ready = blockedStartup === null ? switcher?.agentdReady() : Promise.resolve();
      void ready?.then(() => {
        if (agentdState !== state) return;
        runtime.send({ kind: 'agentdReady' });
        pushToTalk?.refreshLocale();
      });
      void Promise.all([ready, shellStarted]).then(() => mainOpener.prepare());
      void observation?.load().then(() => menus.refreshIcon());
      reports?.agentdReady();
      if (hotkeysInitialized) syncHotkeys();
      // A first launch: 语音 by whether her voice would be slow on this machine, asked once per app run; a change restarts agentd and its services.
      if (!voiceAsked && agentdClient) {
        voiceAsked = true;
        void firstVoiceLaunch({ agentd: agentdClient, read: readObject, save: (values) => saveSettings(configPath, values) }).then((on) => {
          if (on === null) return;
          log(`first launch voice ${on ? 'on' : 'off: her voice would be slow on this machine'}`);
          settingsChanges.changed(['plugins.voice']);
          if (on !== supervisor!.plugins.voice) agentdRestart!.restart(false);
        }, (e) => log(`first launch voice not set: ${errorText(e)}`));
      }
    }
    desktop?.agentd(state.kind === 'running');
    if (state.kind !== 'running') annotations.clear();
    syncTalk(switcher?.busy === true);
    syncAttentionDemand();
    context?.agentd(state.kind === 'running' && plan().has('context'));
    live?.agentd(state.kind === 'running');
    control?.agentd(state.kind === 'running');
    if (state.kind !== 'running' || !supervisor?.plugins.motion_capture) { endLiveFollows(); frames?.stopMotion(); }
    recorders?.agentd(state.kind === 'running');
  },
  onHealth: (stage, degraded) => runtime.send({ kind: 'agentdHealth', stage, degraded }),
});
const agentdRestart = supervisor && coalescedRestart((full) => { void supervisor.restart(); restartServices('backend', full ? undefined : 'changed'); });
/** shellPlan of the plug-ins agentd runs with: a 重启后台 after a plug-in changed applies it to what starts with agentd. */
const plan = (): ReadonlySet<Subsystem> => shellPlan(supervisor?.plugins ?? DEFAULT_PLUGINS);
/** The platform addon: on macOS the preview's Mach rendezvous with the renderer and the desktop panels' `setPreventsActivation`,
 *  on Windows the preview's named pipe and the foreground our windows give back. */
const nativeAddon = config ? previewAddon(join(import.meta.dirname, 'native/preview.node')) : null;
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
  const service = addon?.rendezvous() ?? null;
  if (!config || !hostLink || !addon || service === null) return null;
  const catalog = config.characterCatalog;
  return new PreviewController({
    view: new WindowPreview({ addon, service, platform: shellPlatform(), window: () => mainWindow, log }),
    avatar: () => ({ character: shownCharacter(), appearance: hostLink.currentAppearance,
      hiddenLayers: hostLink.hiddenLayers }),
    library: async (id) => (catalog ? loadMotionLibrary(catalog, id, shellPlatform()) : null),
    modSettings: (id) => looks?.modSettings(id) ?? {},
    renderArgs: () => [...lookArguments(readObject()), '--agentic-complex-scene-stage', 'charinfo'],
  });
})();
/** The current character for the pages; null while the one to start with is damaged. */
const shownCharacter = () => (blockedStartup === null ? currentCharacterOf(switcher, hostLink, launched) : null);
/** The renderer restart after a package write; the preview keeps each action's old bundle until told. */
const restartAfterPackageChange = () => { void renderer?.restart(); preview?.packagesChanged(); };
const switcher = config && hostLink && (() => {
  const sw = new CharacterSwitch(linkSwitchPorts({
    link: hostLink, supportDir, agentd: agentdClient,
    agentdRunning: () => agentdState.kind === 'running', restartAvatar: () => { void renderer?.restart(); },
    renderable: (id) => !hostLink.hidden && config.characters.find((c) => c.id === id)?.renderEnabled !== false,
    known: (id) => config.characters.some((c) => c.id === id),
    log: companionLog,
  }));
  hostLink.on((e) => { if (e.kind === 'character' && blockedStartup === null) sw.avatar(e.event); });
  return sw;
})();
const unloadable = config?.characterCatalog && hostLink ? new UnloadablePackages(catalogPackage(config.characterCatalog)) : null;
if (unloadable) hostLink!.on((e) => { if (e.kind === 'character') unloadable.follow(e.event); });

async function recoverRole(id: string, repaired = false, owner?: CharacterHold) {
  if (blockedStartup === null || (repaired && blockedStartup !== id)) return null;
  const role = config?.characters.find((c) => c.id === id);
  if (!config || !supervisor || !agentdClient || !role) {
    return { ok: false as const, stage: 'prepare' as const, reason: 'unknown_character' };
  }
  const render = role.renderEnabled !== false && hostLink?.hidden !== true;
  if (render && (renderer === null || hostLink === null)) {
    return { ok: false as const, stage: 'avatar' as const, reason: 'load_failed' };
  }
  const hold = owner ?? switcher?.hold();
  if (!hold || !switcher?.ownsHold(hold)) return { ok: false as const, stage: 'prepare' as const, reason: 'busy' };
  try {
    if (!await verifyStartupRole(config, id, startupTool(config))) return { ok: false as const, stage: 'prepare' as const, reason: 'invalid_package' };
    const client = new AgentdClient(agentdClient.runtimePath, 2);
    const outcome = await activateRoleFromEmpty(id, {
      backend: {
        select: (character) => {
          activatingAgentdRole = character;
          return supervisor.restart();
        },
        state: () => supervisor.state,
        pid: () => supervisor.pid,
        character: async () => {
          const reply = await client.json('GET', '/state');
          const character = reply.body?.character;
          return reply.status === 200 && (character === null || typeof character === 'string') ? character : undefined;
        },
      },
      renderer: render && renderer && hostLink ? {
        select: (character) => {
          activatingRendererRole = character;
          return renderer.restart();
        },
        state: () => renderer.state,
        pid: () => renderer.pid,
        hello: () => hostLink.hello,
      } : null,
      persist: () => {
        saveLastCharacter(supportDir, id);
        return lastCharacter(supportDir) === id;
      },
      log: companionLog,
    });
    if (!outcome.ok) {
      switcher?.emptied();
      return outcome;
    }
    blockedStartup = null;
    if (outcome.rendererReady) switcher?.avatar({ kind: 'current', id });
    switcher?.agentdReported(id);
    return { ok: true as const };
  } catch (error) {
    companionLog(`character recovery ${id}: ${errorText(error)}`);
    return { ok: false as const, stage: 'prepare' as const, reason: 'load_failed' };
  } finally {
    activatingAgentdRole = null;
    activatingRendererRole = null;
    if (!owner) hold.release();
  }
}
const mmdSync = config?.characterCatalog && hostLink && switcher ? shellMmdSync({
  catalog: config.characterCatalog,
  runTool: (script, args, progress, signal) => runAgentdTool(config.python, PYTHON_FLAGS, config.agentdDir, script, args, progress, signal),
  reload: () => reloadAvatar({ switcher, supervisor: { restartAvatar: restartAfterPackageChange },
    log: companionLog }, hostLink),
  current: () => switcher.current,
  log: (line) => companionLog(`AVATAR ${line}`),
}) : null;
const characterName = (id: string) => config?.characters.find((c) => c.id === id)?.name ?? id;
const titleOverlay = config && new TitleOverlay({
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
const followGender = (id: string | null) => setCharacterGender(config?.characterCatalog && id ? catalogGender(config.characterCatalog, id) : undefined);
followGender(launched || null);
if (switcher) {
  switcher.onChange = (view) => {
    if (!view.switching) followGender(view.current);
    runtime.send({ kind: 'character', view });
    titleOverlay?.view(view);
    if (danceOn({ config: { path: configPath } })) void mmdSync?.sync.follow(view.current);
    syncTalk(view.switching);
    menus.refreshIcon();
  };
}
/** No 按住说话 while the character switches. The panels' voice mark follows it. */
function syncTalk(switching: boolean): void {
  const on = agentdState.kind === 'running' && !switching && plan().has('pushToTalk');
  pushToTalk?.agentd(on);
  hotkeys?.talk(on && pushToTalk !== null);
  desktop?.pushState();
}
const store = runtimePath === null ? null : new AgentStore(runtimePath, undefined, companionLog);
const feedSource = store && new FeedSource(store);
/** voice_state events seen; a /diag/state read that one overtook is dropped. */
let voiceStates = 0;
store?.subscribe((e) => {
  if (e.event === 'speech_failed') return desktop?.source.speechFailed(e.data);
  const tts = e.event === 'voice_state' ? agentdTts(e.data) : null;
  if (!tts) return;
  voiceStates += 1;
  runtime.send({ kind: 'tts', view: tts });
  desktop?.source.setVoiceBase(JSON.parse(e.data));
  // The local engine's processes start and end with the voice's state changes; their pids are only in /diag/state.
  void seedTts(agentdState, false);
});
/** agentd sends voice_state only on a change: the voice it starts with is read once per run (`seed`); every read also
 *  keeps the local engine's pids. */
async function seedTts(run: ChildState, seed = true): Promise<void> {
  if (agentdClient === null) return;
  const seen = voiceStates;
  try {
    const reply = await agentdClient.text('GET', '/diag/state');
    const body: unknown = reply.status === 200 ? JSON.parse(reply.body) : null;
    if (agentdState !== run || voiceStates !== seen) return;
    voicePids = diagVoicePids(body);
    const tts = diagTts(body);
    if (seed && tts) {
      runtime.send({ kind: 'tts', view: tts });
      desktop?.source.setVoiceBase((body as { connections: { tts: unknown } }).connections.tts);
    }
  } catch (e) {
    companionLog(`tts state: /diag/state failed: ${errorText(e)}`);
  }
}
store?.subscribe((e) => turnMarks?.feed(e));
store?.subscribe((e) => void handleNudge(e, hostLink, helper, { helperY: helperYFor(), mainHeight: () => screen.getPrimaryDisplay().bounds.height },
  companionLog));
store?.subscribe(annotations.receive);
store?.subscribe(closeEndedApproval);
store?.subscribe((e) => handleSettingsChanged(e, settingsKeysChanged));
function settingsKeysChanged(keys: string[]): void {
  settingsChanges.changed(keys);
  if (keys.includes('reply_language') || keys.includes('ui_language')) pushToTalk?.refreshLocale();
  if (keys.includes('plugins.dance') && !danceOn({ config: { path: configPath } })) mmdSync?.sync.cancel();
}
const sharedBlacklist = config && (!process.argv.includes('--no-attention') || process.argv.includes('--control'))
  ? new BlacklistFile(join(config.agentdStateDir, 'blacklist.json'), (e) => recordError(supportDir, e))
  : null;
let axWatch: AxWatchMux | null = null;
let workspaceWatch: WorkspaceWatch | null = null;
const helper = config && new HelperSupervisor({
  executable: helperExecutable(APP_DIR, undefined, CONTENTS), supportDir, clientVersion: app.getVersion(),
  ownPids: () => pidsOf(process.pid, renderer?.pid),
  onStatus: (state) => {
    helperState = state;
    const running = state.kind === 'running';
    if (running) void screenKeys?.read();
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
    collaboration?.event(e.event, e.data);
    attention?.event(e.event, e.data);
    watchers?.event(e.event, e.data);
    recorders?.event(e.event, e.data);
    live?.event(e.event, e.data);
    helperDisplays?.event(e.event, e.data);
    control?.event(e.event, e.data);
  },
});
const pidsOf = (...pids: (number | undefined)[]) => pids.filter((pid) => pid !== undefined);
const shellPids = () => pidsOf(process.pid, helper?.pid);
/** Windows: the displays' keys in the placement files, from the helper (screens.ts DisplayKeys); null on macOS. */
const screenKeys = config && helper && displayKeys((op) => helper.request(op), (line) => appendLog(supportDir, 'placement', line),
  savedDisplayKeys(supportDir));
axWatch = helper && !process.argv.includes('--no-attention') ? new AxWatchMux(helper) : null;
workspaceWatch = helper && !process.argv.includes('--no-attention') ? new WorkspaceWatch(helper) : null;
const cpuSeconds = helper ? processUsageReader(helper) : null;
const processHistory = new ProcessHistory();

const noPushToTalk = process.argv.includes('--no-push-to-talk');
/** `voice.onTrial`'s values for the guide's voice step. */
const voiceTrials = new PushSource('trial', { replay: false });
function savedVoiceHotkey(): string {
  const key = readObject().voice_hotkey;
  return typeof key === 'string' ? key : current({}, null, shellPlatform()).values.voice_hotkey as string;
}
const pushToTalk = config && helper && agentdClient !== null && !noPushToTalk ? new PushToTalk(savedVoiceHotkey(), {
  helper,
  platform: shellPlatform(),
  sharedVoice: () => collaboration?.press() ?? null,
  onDockEnd: () => desktop?.endDockTalk(),
  onAvailability: () => collaboration?.syncVoice(),
  agentd: agentdClient.text.bind(agentdClient),
  ...(turnMarks && { marks: turnMarks }),
  stopSpeech: (generation) => { hostLink?.stopSpeech(generation); },
  onHint: (hint) => {
    desktop?.source.setVoiceHint(hint);
    menus.refreshIcon();
  },
  onTrial: (trial) => voiceTrials.send(trial),
  escape: {
    hold: (pressed) => {
      if (!globalShortcut.register('Escape', pressed)) companionLog('VOICE escape_failed');
    },
    release: () => globalShortcut.unregister('Escape'),
  },
  locale: () => replyLocale(agentdClient.json.bind(agentdClient), i18n.language as UiLanguage),
  micDevice: () => settingsNow().mic_device as string,
  frontWindow: (): Promise<LookWindow | null> => voiceFrontWindow((supervisor?.plugins ?? DEFAULT_PLUGINS).screen_reading,
    attention?.reading ?? false, attention?.lastSample ?? null, shellPids(),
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
  savedHotkey: () => readObject().voice_hotkey,
}) : null;
let collaborating = false;
let mocapLiveActive = false;
let mocapLiveEndedAt = 0;
const attention = config && helper && agentdClient !== null && workspaceWatch && axWatch && sharedBlacklist ? shellAttention({
  argv: process.argv, helper, workspace: workspaceWatch, axWatch,
  blacklist: sharedBlacklist, agentd: agentdClient,
  settings: peekObject, plan, media: attentionMediaNeeded,
  ownPids: shellPids,
  userSpeaking: () => pushToTalk?.held ?? null,
  log: companionLog,
  // The renderer's only pause for lock and sleep.
  onSystemPaused: (paused) => {
    if (paused) { endLiveFollows(); frames?.stopMotion(); }
    hostLink?.setSystemPaused(paused);
    desktop?.syncClock();
  },
  onSample: (s, freshWorkspace) => {
    watchers?.sampled(s, freshWorkspace);
    recorders?.sampled(s);
    context?.update(s, freshWorkspace);
    live?.sampled(s);
  },
  helperY: helperYFor(),
  ownCaptureRecent: (): boolean => (context?.ownCaptureRecent() ?? false) || (live?.ownCaptureRecent() ?? false) || mocapLiveActive
    || (Date.now() - mocapLiveEndedAt < 3000),
  nearClicks: (): number | null => watchers?.nearClicks10s() ?? null,
}) : null;
function attentionMediaNeeded(): boolean {
  return plan().has('attention') || rendererState.kind === 'running' || watchers?.fullscreenHidden === true;
}

function endMocapLive(): void {
  if (!mocapLiveActive) return;
  endLiveFollows();
  frames?.stopMotion();
  mocapLiveActive = false;
  mocapLiveEndedAt = Date.now();
  syncAttentionDemand();
  hostLink?.sendLivePose({ active: false });
}

function syncAttentionDemand(): void {
  const recovering = visibility.reason === 'fullscreen';
  // Collaboration and live mocap need the lock and focus signals even during renderer startup. It never enables /context/attention.
  const needed = collaborating || mocapLiveActive || attentionMediaNeeded() || recovering || plan().has('context');
  attention?.agentd(agentdState.kind === 'running' && needed);
}

/** Seconds since the last key press from the attention sample; falls back to Electron's system idle time before one arrives or when input sensing is off. */
const readKeyIdle = () => attention?.lastSample?.input?.idles.key ?? powerMonitor.getSystemIdleTime();
/** `POST /behavior/window_scene`: a reply later than SCENE.answer no longer counts, so the post gives up within it. */
const sceneClient = agentdClient && new AgentdClient(agentdClient.runtimePath, 0.75);
/** This process to agentd, whose scene seq starts over with it. */
const sceneSession = randomUUID();
const watchers = config && hostLink && helper && workspaceWatch ? shellWatchers({
  argv: process.argv, helper, workspace: workspaceWatch, link: hostLink, saved: peekObject,
  cursor: c3Pointer,
  unitAt: (p) => unitAt(space.pointFromC3(p)),
  ownPids: shellPids,
  attention: () => attention,
  // Not posted before agentd runs: the scene heartbeat sends the latest one then.
  windowScene: async (seq, scene) => sceneClient && agentdState.kind === 'running'
    ? agentdPost(sceneClient)('/behavior/window_scene', { session: sceneSession, seq, scene }) : { status: 0, body: null },
  avatarHidden: () => hostLink.hidden, setHidden: (hidden, reason) => { setAvatarHidden(hidden, reason); },
  log: companionLog,
  linkLog: (line) => appendLog(supportDir, 'hostlink', line),
}) : null;
const recorders = config && helper && agentdClient !== null && workspaceWatch && axWatch && sharedBlacklist ? shellRecorders({
  argv: process.argv, helper, axWatch, workspace: workspaceWatch, blacklist: sharedBlacklist, agentd: agentdClient,
  saved: peekObject, ownPids: shellPids, plan,
  attention: () => attention,
  log: companionLog,
}) : null;
const context = config && helper && agentdClient !== null && axWatch && sharedBlacklist ? shellContext({
  argv: process.argv, helper, axWatch, blacklist: sharedBlacklist, agentd: agentdClient, plan,
  settings: readObject, attention: () => attention, refreshAttention: () => attention?.refresh(),
  ownPids: shellPids,
  log: companionLog,
  onLook: lookReceipt(() => desktop),
}) : null;
store?.subscribe((e) => context?.feed(e));
const collaboration: CollaborationPanel | null = agentdClient && new CollaborationPanel(PRELOAD, agentdClient, macAddon, () => {
  if (!collaboration?.voiceSelected()) pushToTalk?.endSharing();
  desktop?.pushState();
}, () => !!pushToTalk?.canShare, helper ? () => focusClear(helper) : undefined, () => {
  const sample = placer?.anchorSample(), body = sample?.visual ?? sample?.body;
  return [...(body ? [body] : []), ...desktop?.visibleCards() ?? []].map(toDip);
}, {
  log: message => { if (config) companionLog('LIVE panel ' + message); },
  draftTarget: () => live?.draftTarget() ?? null,
  dictation: helper && config && !noPushToTalk ? {
    request: (op, data, signal) => helper.request(op, data, signal),
    locale: () => replyLocale(agentdClient.json.bind(agentdClient), i18n.language as UiLanguage),
    device: () => settingsNow().mic_device as string,
    missing: (locale, model) => pushToTalk?.offerModel(locale, model),
  } : undefined,
  // The saved scope, not the ended session's.
  restart: async (_scope, options) => { await collaborate?.('start', options); },
  withdraw: cause => live?.withdraw(cause),
});

function collaborationAreas(): KeepClearRect[] {
  if (!collaborating || hostLink?.hidden) return [];
  const panel = collaboration?.frame();
  const areas: KeepClearRect[] = panel ? [{ kind: 'dialog', frame: space.fromDip(panel) }] : [];
  for (const frame of annotationOverlay?.occupied() ?? []) areas.push({ kind: 'control', frame });
  return areas;
}
const collaborate = agentdClient && helper && collaboration ? collaborationEntry({
  client: agentdClient,
  enabled: () => !!live && supervisor?.plugins.screen_live === true,
  paused: () => !attention?.reading || hostLink?.hidden === true,
  focus: () => collaboration.focus(),
  permissions: () => helper.request('permissions.status', {}),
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
}) : null;
const media = new ScreenReader(PRELOAD);
const helperDisplays = helper && helperSharesDisplays() ? new HelperDisplays({
  page: media, helper,
  screens: () => screen.getAllDisplays().map(d => ({ id: d.id, bounds: captureBounds(screen, d.bounds) })),
  log: companionLog,
}) : null;
let motionSources = new Set<string>();
const collaborationPids = () => pidsOf(process.pid, helper?.pid, renderer?.pid);
const avatarExcluded = () => rendererExcludesCapture() && readObject().hide_on_screen_capture !== false;
protectOverlays(avatarExcluded);
const frames: FrameHub | null = helper && sharedBlacklist && new FrameHub({
  reader: helperDisplays ?? media, displays: helperDisplays ? () => helperDisplays.displays() : displays, screens: displays, cursorScreen, helper,
  blacklist: () => sharedBlacklist.rules(),
  drawing: () => annotationOverlay?.drawingWindow ?? null,
  panelBounds: () => collaboration?.bounds() ?? null,
  avatar: () => {
    const pid = renderer?.pid, windowId = hostLink?.avatarWindowNumber;
    if (!pid || !windowId) return null;
    const box = avatarFigure();
    if (!box) return null;
    return { pid, windowId, bounds: { x: box.x, y: helperYFor()(box.y, box.h, screen.getPrimaryDisplay().bounds.height), width: box.w, height: box.h } };
  },
  uncaptured: ids => helperDisplays ? helperDisplays.uncaptured(ids) : avatarExcluded() ? ids.filter(id => id === hostLink?.avatarWindowNumber) : [],
  avatarExcluded,
  ownPids: collaborationPids,
  paused: () => !attention?.reading || hostLink?.hidden === true, front: () => attention?.lastSample ?? null,
  panelFocused: () => collaboration?.holdingFocus() ?? false,
});
const live = config && helper && agentdClient !== null && sharedBlacklist && attention && store ? new LiveStream({
  helper, agentd: agentdClient, frames: frames ?? undefined,
  windowScreen: bounds => {
    const display = screen.getAllDisplays().find(d => {
      const b = captureBounds(screen, d.bounds);
      return b.x <= bounds.x && b.y <= bounds.y && b.x + b.width >= bounds.x + bounds.width &&
        b.y + b.height >= bounds.y + bounds.height;
    });
    return display ? JSON.stringify([display.id, display.scaleFactor, display.rotation]) : null;
  },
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
    collaboration?.show(hostLink?.hidden ? null : id, desktop, standby && !hostLink?.hidden);
  },
  changed: status => {
    collaboration?.state(status);
    if (hostLink) hostLink.actingThrough = status.phase === 'acting';
    annotationOverlay?.prepareAction(status.phase === 'acting' && status.receiving && !hostLink?.hidden);
    desktop?.pushState();
  },
  notice: (code, request) => collaboration?.notice(code, request),
  panelFocused: () => collaboration?.holdingFocus() ?? false,
  feed: (onEvent, onReload) => {
    const events = store.subscribe(onEvent), reloads = store.onReload(onReload);
    return () => { events(); reloads(); };
  },
  enabled: () => supervisor?.plugins.screen_live ?? false,
  blacklist: () => sharedBlacklist.rules(),
  ownPids: collaborationPids,
  paused: () => !attention.reading || hostLink?.hidden === true,
  now: Date.now,
  log: companionLog,
}) : null;
const windowHandover = config && helper ? shellWindowHandover({ argv: process.argv, helper, settings: readObject,
  helperY: helperYFor(), mainHeight: () => screen.getPrimaryDisplay().bounds.height, desktop: () => desktop }) : null;
/** The computer control host over the helper (src/main/control/shell.ts), for agentd's desktop tools, whatever the plug-ins:
 *  it refuses reading while screen_reading and computer_use are off in config.json and acting while computer_use is off; none
 *  with `--no-attention` unless `--control` is given. */
const control = config && helper && sharedBlacklist ? shellControl({
  argv: process.argv, helper, blacklist: sharedBlacklist, supportDir, configPath,
  saved: (path) => loadConfig(path),
  sharedCrop: target => frames?.control(target) ?? Promise.resolve(null),
  ownPids: collaborationPids,
  panelFocused: () => collaboration?.holdingFocus() ?? false,
  log: companionLog,
  onState: (state) => {
    desktop?.source.setComputerUse(state);
    desktop?.pushState();
  },
}) : null;
if (control) store?.subscribe((e) => control.feed(e));
const observation = agentdClient && new ObservationControl({
  request: agentdClient.json.bind(agentdClient),
  paused: () => attention?.pauseIntake(),
  changed: () => {
    menus.refreshIcon();
    desktop?.pushState();
  },
});
store?.subscribe((e) => observation?.receive(e));
const diagStream = runtimePath === null ? null : new FeedClient(runtimePath, '/diag/stream',
  (line) => companionLog(`DIAG ${line}`));
const diagSource = diagStream && new SharedSource((emit) => diagStream.start((e) => emit({ event: e.event, id: e.id ?? null, data: e.data })),
  () => diagStream.stop());

/** The surface, document state and, for a desktop panel, its own ops of each web contents that has the bridge, by id. */
const pages = new Map<number, { surface: Surface; page: PageSession; ops?: ReadonlyMap<string, Handler<PageSession>> }>();
const pageContents = new WeakMap<PageSession, WebContents>();
let desktop: DesktopAssembly | null = null;
let mainWindow: BrowserWindow | null = null;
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
let hotkeysInitialized = false;
let hotkeysReading: boolean | null = null;
/** `settings.onChange`: config.json keys something other than a settings page changed. */
const settingsChanges = new SettingsChanges();
settingsChanges.subscribe(() => {
  attention?.refresh();
  desktop?.pushState();
  protectOverlays(avatarExcluded);
});
const hotkeyRecorder = new HotkeyRecorder({ helper, platform: shellPlatform(), pause: (on) => pushToTalk?.pause(on) });
const visibility = new AvatarVisibility({
  after,
  expired: () => { setAvatarHidden(false, 'hide_expired'); },
});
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
const interaction = config && agentdClient !== null ? interactionShell({
  request: agentdClient.text.bind(agentdClient),
  settings: readObject, link: hostLink, desktop: () => desktop,
  saveSettings: saveRows,
  openSessions: () => openMainAt(sessionsRoute()),
  onContextMenu: (at, held) => {
    const p = space.rectFromC3({ x: at.x, y: at.y, w: 0, h: 0 });
    if (desktop) desktop.openWheel({ x: p.x, y: p.y }, held);
    else companionLog('wheel: no desktop panels to open it in');
  },
  onRingPointer: (phase, at) => {
    const p = space.rectFromC3({ x: at.x, y: at.y, w: 0, h: 0 });
    desktop?.ringPointer(phase, { x: p.x, y: p.y });
  },
  clickThroughChanged: () => {
    runtimeChanged();
    desktop?.pushState();
  },
  log: companionLog,
}) : null;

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
let guideWindow: BrowserWindow | null = null;
const applyGuideAppearance = () => applyAppearance({ ...appearanceNow(), zoom: 1 }, shellPlatform(),
  { theme: nativeTheme, window: guideWindow && !guideWindow.isDestroyed() ? guideWindow : null });
const applyAppearanceNow = () => {
  applyAppearance(appearanceNow(), shellPlatform(), { theme: nativeTheme, window: mainWindow });
  applyGuideAppearance();
};
const applyLanguageNow = () => {
  const language = uiLanguageNow();
  if (language === i18n.language) return;
  void i18n.changeLanguage(language);
  pushToTalk?.refreshLocale();
  setAppMenu();
  for (const contents of webContents.getAllWebContents()) contents.send(LANGUAGE_CHANNEL, language);
};

/** The main window, hidden; `prepared`: made ahead of an open, painting nothing until shown. */
function makeMainWindow(prepared: boolean): BrowserWindow {
  const win = new BrowserWindow({
    ...mainWindowSize(screen.getPrimaryDisplay().workAreaSize), show: false, title: 'Agentic Complex',
    ...(prepared && { paintWhenInitiallyHidden: false }),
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
    const route = pageShortcut(shellPlatform(), input, supervisor?.plugins ?? DEFAULT_PLUGINS);
    if (route === null) return;
    e.preventDefault();
    openMainAt(route);
  });
  const page = pageSessionFor(contents);
  if (serve) {
    pages.set(id, { surface: 'main', page });
    guardWebContents(contents, 'main', webGuard);
  }
  // Subscriptions and the live follow end with the document that made them.
  contents.on('did-start-navigation', (e) => {
    if (!e.isMainFrame || e.isSameDocument) return;
    endMocapLive();
    page.end();
  });
  contents.on('render-process-gone', () => {
    endMocapLive();
    page.end();
  });
  reloadOnceGone(win, serve ? `${ORIGIN}/main.html` : webMissingPage(), (line) => companionLog(`main window ${line}`));
  win.on('unresponsive', () => companionLog('main window page unresponsive'));
  // A hidden page would keep its live capture of the screen running; macOS leaves a hidden fullscreen window's Space black.
  hideOnClose(win, closesOnceGone(contents, () => quitting || mocapLiveActive || win.isFullScreen()));
  // Windows ends the session without `before-quit` (Electron's note on the event): a hide must not hold up its closes.
  win.on('query-session-end', () => { quitting = true; });
  win.on('closed', () => {
    endMocapLive();
    page.end();
    pages.delete(id);
    if (mainWindow === win) mainWindow = null;
  });
  void win.loadURL(serve ? `${ORIGIN}/main.html` : webMissingPage());
  mainWindow = win;
  camera?.mainWindow(win);
  return win;
}

const mainOpener = mainWindowOpener(() => mainWindow, makeMainWindow, supportDir === DEFAULT_SUPPORT_DIR);

function trayIcon(icon: IconBitmap): NativeImage {
  const b = themedTrayIcon() ? squareIcon(icon, nativeTheme.shouldUseDarkColorsForSystemIntegratedUI) : icon;
  return trayImage(nativeImage.createFromBitmap(Buffer.from(b.pixels), { width: b.width, height: b.height, scaleFactor: 2 }));
}

async function confirm(text: string, signal?: AbortSignal): Promise<boolean> {
  const options = { type: 'question' as const, message: text, buttons: [i18n.t('appMain:dialog.cancel'), i18n.t('appMain:dialog.ok')], defaultId: 1, cancelId: 0, signal };
  const { response } = mainWindow?.isVisible() ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
  return response === 1;
}

const FOLDER_PURPOSES = ['scope_root', 'scope_output', 'session_cwd', 'voice_base', 'plugin_folder'] as const;
const folderPrompt = (purpose: string): string => ((FOLDER_PURPOSES as readonly string[]).includes(purpose)
  ? i18n.t(`appMain:picker.folders.${purpose as (typeof FOLDER_PURPOSES)[number]}`) : i18n.t('appMain:picker.folder'));

async function pick(properties: ('openFile' | 'openDirectory')[], message: string, filters?: { name: string; extensions: string[] }[]) {
  // macOS shows the message, Windows only the title.
  const options = { properties, title: message, message, buttonLabel: i18n.t('appMain:picker.choose'), filters };
  // A sheet on a hidden main window never shows; a desktop card asks while the main window may be hidden.
  const parent = mainWindow?.isVisible() ? mainWindow : null;
  const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
}

function surfaceOps(surface: Surface): ReadonlyMap<string, Handler<PageSession>> {
  return registry(opsContext(surface));
}

/** Each overlay's `stack` ops, made at its first open, once what they read is up, and kept for the window it makes again at
 *  each open: a registry's feed source stays subscribed to the store. */
const overlayRegistries = new Map<string, ReadonlyMap<string, Handler<PageSession>>>();
function overlayOps(overlay: 'camera' | 'resize' | 'photo' | 'annotate' | 'grant' | 'cards'):ReadonlyMap<string, Handler<PageSession>> {
  let ops = overlayRegistries.get(overlay);
  if (ops === undefined) overlayRegistries.set(overlay, ops = surfaceOps('stack'));
  return ops;
}

function opsContext(surface: Surface): OpsContext {
  return {
    surface, routes, platform: shellPlatform(), glassSupported: glassOnSystem,
    config: { path: configPath, supportDir: config?.supportDir ?? null, devResources: config?.devResources ?? null,
      agentdStateDir: config?.agentdStateDir ?? null },
    agentd: agentdClient, store, feedSource,
    diag: diagSource,
    components: () => composition?.inUse ?? [],
    supervisor: supervisor && agentdRestart && {
      state: () => supervisor.state, pid: () => supervisor.pid, ...agentdRestart, avatar: () => rendererState,
      restartAvatar: renderer ? restartAfterPackageChange : undefined, avatarPid: () => renderer?.pid,
      whileStopped: (work) => supervisor.whileStopped(work), resetLocalData: () => supervisor.resetLocalData(),
    },
    services: services && {
      view: (id) => services.get(id)!.view, start: (id) => services.get(id)!.begin(), stop: (id) => services.get(id)!.end(),
      restart: (id) => services.get(id)!.again(),
      saved: (id) => {
        restartServices('services save', id);
        void supervisor?.restart();
      },
    },
    avatar: hostLink && linkAvatarHost(hostLink, (hidden) => setAvatarHidden(hidden), {
      captureDir: CAPTURE_DIR,
      captureSaved: notifyCaptureSaved,
    }),
    lookThumbs,
    // agentd sends no voice_state when its voice engine restarts: each read asks it for the pids again.
    cpuSeconds, processHistory, voicePids: async () => {
      if (agentdState.kind === 'running') await seedTts(agentdState, false);
      return voicePids;
    },
    looks, switcher, mmdSync,
    placement: placer,
    preview,
    mocapLive: {
      listSources: async () => {
        if (!frames || !supervisor?.plugins.motion_capture || hostLink?.hidden) {
          motionSources = new Set();
          return [];
        }
        const sources = await desktopCapturer.getSources({
          types: ['window', 'screen'],
          thumbnailSize: { width: 240, height: 150 },
          fetchWindowIcons: false,
        });
        const avatarWindow = hostLink?.avatarWindowNumber;
        const own = [...BrowserWindow.getAllWindows().map((w) => w.getMediaSourceId()), ...(avatarWindow != null ? [`window:${avatarWindow}:0`] : [])];
        const choices = await frames.filterMotionSources(
          withoutOwnWindows(sources, own)
            .map((s) => ({
              id: s.id,
              name: s.name || s.id,
              kind: s.id.startsWith('screen:') ? 'screen' as const : 'window' as const,
              thumbnailDataUrl: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
            })),
        );
        motionSources = new Set(choices.map(c => c.id));
        return choices;
      },
      start: async (stream, id) => {
        if (!frames || !supervisor?.plugins.motion_capture || !motionSources.has(id) || hostLink?.hidden) throw new Error('capture_unavailable');
        await frames.startMotion(stream, id);
      },
      frame: async (stream, part) => {
        if (!frames || !supervisor?.plugins.motion_capture || hostLink?.hidden) throw new Error('stream_ended');
        return frames.motionFrame(stream, part);
      },
      preview: async stream => {
        if (!frames) throw new Error('stream_ended');
        return frames.motionPreview(stream);
      },
      stop: stream => frames?.stopMotion(stream),
      // A pose may still be on its way when the page that follows is gone.
      sendLivePose: (pose) => (mocapLiveActive || !pose.active) && (hostLink?.sendLivePose(pose) ?? false),
      setActive: (active) => {
        if (!active && mocapLiveActive) mocapLiveEndedAt = Date.now();
        mocapLiveActive = active;
        syncAttentionDemand();
      },
    },
    helper,
    dropped: drops && drops.dropped,
    turnMarks: surface === 'main' ? turnMarks : null,
    dockOpen: () => desktop?.holdsWalks ?? false, reducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
    library: config && {
      catalog: config.characterCatalog, get launched() { return launched; },
      characterName: config.characters.find((c) => c.id === config.character)?.name ?? '',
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
        } catch (e) {
          companionLog(`roster not refreshed: ${errorText(e)}`);
        }
      },
    },
    confirm,
    gestured: (page) => desktop?.gestured(page) ?? false,
    shell, clipboard,
    dialog: {
      pickFile: (purpose) => purpose === 'scope_file'
        ? pick(['openFile'], i18n.t('appMain:picker.scopeFile'), [{ name: i18n.t('appMain:picker.files'), extensions: SCOPE_FILE_TYPES }])
        : purpose === 'mocap_video'
          ? pick(['openFile'], i18n.t('appMain:picker.mocapVideo'), [{ name: i18n.t('appMain:picker.video'), extensions: ['mp4', 'mov', 'webm', 'mkv', 'avi'] }])
          : purpose === 'voice_model'
            ? pick(['openFile'], i18n.t('appMain:picker.voiceModel'), [{ name: i18n.t('appMain:picker.voiceModelType'), extensions: ['gguf'] }])
            : purpose === 'voice_reference'
              ? pick(['openFile'], i18n.t('appMain:picker.voiceReference'), [{ name: i18n.t('appMain:picker.audio'), extensions: ['wav'] }])
              : purpose === 'plugin_package'
                // macOS's panel takes the package or its folder; Windows's takes files only, and plugin_folder asks for a folder.
                ? pick(filesOrFolderProperties(false).filter((p) => p !== 'multiSelections'), i18n.t('appMain:picker.plugin'),
                  [fileFilter(i18n.t('appMain:picker.pluginType'), ['acplugin', 'zip'])])
                : pick(['openFile'], i18n.t('appMain:picker.runtime')),
      pickFolder: (purpose) => pick(['openDirectory'], folderPrompt(purpose)),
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
      enabled: () => openAtLogin(app, config?.supportDir === DEFAULT_SUPPORT_DIR, windowsLauncher, explicitConfig),
      set: (on) => app.setLoginItemSettings(windowsLauncher ? { path: windowsLauncher, openAtLogin: on } : { openAtLogin: on }),
    },
    desktopShortcut: windowsLauncher && !explicitConfig ? (on) => windowsDesktopShortcut(windowsLauncher, companionLog, on) : undefined,
    uiLanguage: uiLanguageNow,
    saved: {
      fps: () => { hostLink?.fpsSettingsChanged(); },
      hotkey: (key, name) => {
        if (key === 'voice_hotkey') pushToTalk?.hotkeySaved(name);
        hotkeys?.saved(key, name);
        desktop?.hotkeySaved(key, name);
      },
      appearance: applyAppearanceNow,
      language: applyLanguageNow,
      weather: () => weather?.saved(),
      touch: () => { hostLink?.touchSettingsChanged(); },
      soundOutput: () => { hostLink?.soundOutputChanged(); },
      renderLive: (keys) => sendLiveRender(hostLink, readObject(), keys, () => { void renderer?.restart(); }, companionLog),
    },
    settingsChanges, settingsChanged: (keys) => {
      settingsKeysChanged(keys);
      if (keys.includes('render_camera_auto_closeup')) camera?.closeup.refresh();
    },
    openOnboarding: () => guide.begin(),
    quit: () => app.quit(),
    adjustCamera: camera ? () => camera.camera.begin() : null,
    checkUpdates,
    endOnboarding: (destination) => guide.end(destination),
    openQuickInput: config && (() => { desktop?.openQuickInput(); }),
    greet: config && hostLink && agentdClient !== null ? guideGreeting(hostLink, agentdClient) : null,
    openMain: openMainAt,
    unregisteredHotkeys: () => unregisteredHotkeys(hotkeys, desktop?.quickInputFailed ?? null, pushToTalk?.failedHotkey ?? null),
    hotkeyRefusalCodes: (): Record<string, string> => (pushToTalk?.failedCode ? { voice_hotkey: pushToTalk.failedCode } : {}),
    recordHotkey: surface !== 'stack' ? (rightOption, page) => {
      const sender = page && pageContents.get(page);
      const win = sender && !sender.isDestroyed() ? BrowserWindow.fromWebContents(sender) : null;
      return hotkeyRecorder.record(rightOption, win?.webContents ?? mainWindow?.webContents ?? null);
    } : null,
    runtime: { snapshot: () => runtimeJson(runtime.snapshot), events: runtimeEvents },
    look: context && (() => context.look(true)),
    lookTarget: context && (() => context.lookTarget()),
    computerUse: control,
    grantGuide,
    log,
  };
}

function makeServe(): UiServe | null {
  try {
    const packagedPages = bootstrapError === null ? webRoot(RESOURCES, packaged) : null;
    const { root, art } = pagesRoot({ devWeb: DEV_WEB, webSrc: WEB_SRC, packaged: packagedPages, webDist: CONTENTS === null ? WEB_DIST : null,
      uiArt: UI_ART, devResources: config?.devResources ?? null });
    if (root === null) {
      log(`no web UI: ${bootstrapError !== null ? 'the packaged launch failed' : 'the app has no web-ui component'}; showing the error page`);
      return null;
    }
    const catalog = config?.characterCatalog ?? null;
    const gameUi = packagedPages === null ? GAME_UI : null;
    return uiServer(root, art, catalog === null ? null : (id, kind) => characterArt(catalog, id, kind), gameUi,
      lookThumbs ? (id, look) => lookThumbs.bytes(id, look) : null);
  } catch (e) {
    log(`no web UI (${errorText(e)}); showing the error page`);
    return null;
  }
}

function guideGreeting(link: HostLink, client: AgentdClient): (destination: OnboardingDestination | null) => void {
  return (destination) => void greetOnDesktop({
    character: () => link.currentCharacter,
    agentd: client,
    playChain: (character, start) => playToEnd(link, randomUUID(), character, start, companionLog),
    log: companionLog,
  }, destination).catch((e: unknown) => companionLog(`ONBOARDING greeting failed: ${errorText(e)}`));
}

const watchDesktopState: Handler<PageSession> = (args, page) => {
  if (!desktop) throw new BridgeFailure('unavailable', i18n.t('appMain:desktop.notReady'));
  return watch('desktop.onState', desktop.stateSource)(args, page);
};

/** The guide's ops and their context, made at its first open with a config and kept for every later open, as overlayOps
 *  keeps an overlay's; each open gets a new guide from step 1 (`newGuide`). */
let guideRegistry: { ops: ReadonlyMap<string, Handler<PageSession>>; ctx: OpsContext } | null = null;
function guideOpen(): ReadonlyMap<string, Handler<PageSession>> {
  if (guideRegistry === null) {
    const ctx = opsContext('onboarding');
    guideRegistry = { ctx, ops: new Map([...registry(ctx), ['desktop.onState', watchDesktopState]]) };
  }
  return newGuide(guideRegistry.ops, guideRegistry.ctx);
}
const guide = onboardingWindow({
  configPath,
  makeWindow: (options) => {
    const win = new BrowserWindow({ ...options, ...mainWindowGround(shellPlatform(), appearanceNow().glass),
      webPreferences: pagePreferences() });
    guideWindow = win;
    win.on('closed', () => { if (guideWindow === win) guideWindow = null; });
    win.webContents.on('dom-ready', () => applyGuideAppearance());
    reloadOnceGone(win, `${ORIGIN}/main.html#/onboarding`, (line) => companionLog(`guide window ${line}`));
    return win;
  },
  served: () => serve !== null,
  workArea: () => screen.getPrimaryDisplay().workAreaSize,
  ops: () => (config ? guideOpen() : null),
  register: (contents, page, guideOps) => pages.set(contents.id, { surface: 'onboarding', page, ops: guideOps }),
  unregister: (id) => pages.delete(id),
  openMain: openMainAt,
  activate: supportDir === DEFAULT_SUPPORT_DIR,
  guard: webGuard,
  log,
});

function desktopState(): Record<string, unknown> {
  const s = readObject();
  const id = shownCharacter();
  return {
    hidden: hostLink?.hidden ?? false, clickThroughAll: hostLink?.clickThroughAll ?? false, freeRoam: !stayInPlace(s),
    framing: s.framing === 'bust' ? 'bust' : 'full',
    quietUntil: observation?.quietUntil() ?? null, meeting: observation?.meeting() ?? false, pausedUntil: observation?.pausedUntil() ?? null,
    hiddenUntil: hostLink?.hidden ? visibility.hiddenUntil : null,
    showPresence: s.desktop_presence !== false, showHoverHints: s.desktop_hover_hints !== false, ...desktopBubble(s, shellPlatform()),
    character: id && { id, name: characterName(id) }, characters: (config?.characters ?? []).map((c) => ({ id: c.id, name: c.name })),
    screens: screen.getAllDisplays().map((d) => ({ id: String(d.id), name: d.label, current: String(d.id) === (placer?.currentScreen() ?? null) })), hotkeys: desktopHotkeys(s, shellPlatform()),
    pips: { agentd: processState(agentdState, supervisor?.pid), avatar: processState(rendererState, renderer?.pid),
      voice: pushToTalk?.voice ?? 'off', helper: helper ? processState(helperState, helper.pid) : null },
    computerUseActive: control ? control.computerUse.active : false,
    ...(live && { live: { ...live.status(), voice: collaboration?.voiceSelected() === true } }),
    plugins: PLUGIN_IDS.filter((id) => (supervisor?.plugins ?? DEFAULT_PLUGINS)[id]),
    playing: play.id, poses: camera ? desktopPoses(camera.poses) : null, playback: reports?.playback() ?? {},
    capture: !!hostLink && hostLink.capabilities.includes('capture') && hostLink.companionCapabilities.includes('capture'),
  };
}

function runtimeChanged(): void {
  runtime.send({ kind: 'child', name: 'agentd', state: agentdState, pid: supervisor?.pid ?? null });
  runtime.send({ kind: 'child', name: 'avatar', state: rendererState, pid: renderer?.pid ?? null });
  for (const service of services?.values() ?? []) runtime.send({ kind: 'service', id: service.id, view: service.view });
  runtime.send({ kind: 'visibility', view: { hidden: hostLink?.hidden ?? false, reason: visibility.reason,
    fullscreenHidden: watchers?.fullscreenHidden ?? false, clickThroughAll: hostLink?.clickThroughAll ?? false } });
  menus.refreshIcon();
  desktop?.pushState();
}

function setAvatarHidden(hidden: boolean, reason = 'user'): boolean {
  const wasHidden = hostLink?.hidden === true;
  const sent = hostLink?.setVisible(!hidden, hidden || !wasHidden) ?? false;
  visibility.set(hidden, reason);
  reports?.visibility(hidden, reason);
  if (!['fullscreen', 'fullscreen_exit'].includes(reason)) watchers?.userSetHidden();
  renderer?.setEnabled(!hidden);
  if (hidden) {
    annotations.clear();
    // The service revokes sharing on hide. Drop the window immediately so an outstanding
    // draft_begin reply cannot open the microphone after the character disappears.
    collaboration?.show(null, false);
    cardTable?.hidden();
    endLiveFollows();
    frames?.stopMotion();
  }
  syncAttentionDemand();
  // agentd's intake is off while she is hidden.
  if (hidden) attention?.pauseIntake();
  attention?.refresh();
  runtimeChanged();
  return sent || renderer != null;
}

function openMainAt(route: string, activate = true): void {
  if (!activate && mainWindow?.isFocused()) return;
  mainOpener.open(activate);
  if (mainWindow) pages.get(mainWindow.webContents.id)?.page.pushRoute(route.replace(/^#/, ''));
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
  characters: () => config && config.characters.map((c) => ({ id: c.id, name: c.name })),
  currentCharacter: () => shownCharacter(),
  processes: () => processStatus(config === null, agentdState, rendererState, [rendererState, agentdState,
    ...[...services?.values() ?? []].flatMap((s) => (s.supervised ? [s.state.kind === 'external' ? { kind: 'running' } as const : s.state] : []))]),
  link: hostLink, switcher: switcher && {
    get busy() { return switcher.held || switcher.busy; },
    async switchOutcome(id) {
      const recovery = await recoverRole(id);
      if (recovery === null) return switcher.switchOutcome(id);
      return recovery.ok ? { kind: 'switched' } : { kind: 'failed', stage: recovery.stage, reason: recovery.reason };
    },
  }, observation, pushToTalk,
  desktop: () => desktop, placer: () => placer,
  restartChildren: () => {
    void supervisor?.restart();
    restartServices('children');
    void renderer?.restart();
  },
  openMain: openMainAt, quit: () => app.quit(),
  notice: (id, title) => desktop?.source.addFailure(id, title),
  setIcon: (icon: IconBitmap) => tray?.setImage(trayIcon(icon)),
});
const updatesOn = CONTENTS !== null && !explicitConfig && typeof AAC_UPDATE_REPO === 'string' && PACKED_CHANNEL !== null;
/** A beta build without a saved channel saves its own, or a stable release from the beta feed would move the user to 稳定版. */
const preserveBetaChannel = (channel: UpdateChannel): void => {
  if (channel !== 'beta' || readObject().update_channel !== undefined) return;
  try {
    saveSettings(configPath, { update_channel: 'beta' });
  } catch (e) {
    companionLog(`update_channel not saved: ${errorText(e)}`);
  }
};
if (updatesOn && config !== null) preserveBetaChannel(PACKED_UPDATE_CHANNEL);
const updater = new Updater({
  enabled: updatesOn,
  auto: () => readObject().auto_update_check !== false,
  packed: PACKED_CHANNEL,
  channel: () => settingsNow(PACKED_UPDATE_CHANNEL).update_channel as UpdateChannel,
  manager: (prerelease, options) => githubManager(AAC_UPDATE_REPO!, prerelease, options),
  preserveChannel: preserveBetaChannel,
  ask: async (message, detail, buttons) =>
    (await dialog.showMessageBox({ type: 'info', message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true })).response,
  quit: () => app.quit(),
  log: companionLog,
});
const checkUpdates = updatesOn ? () => { void updater.check(true); } : undefined;

function showAvatarLoading(loading: Loading): void {
  desktop?.source.setAvatarLoading(loading.kind === 'loading'
    ? { kind: 'loading', character: characterName(loading.character), title: AVATAR_STAGE_TITLES[loading.stage] ?? loading.stage }
    : loading.kind === 'recovering' ? { ...loading, character: characterName(loading.character) } : loading);
}

/** config.json `desktop_hover_hints`, read at most once a second. */
const hoverHints = { on: true, at: -Infinity };

function startDesktop(): void {
  if (!config || !serve || agentdClient === null) return;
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
    clickThroughAll: () => hostLink?.clickThroughAll ?? false,
    register: (contents, page, panelOps) => pages.set(contents.id, { surface: 'stack', page, ops: panelOps }),
    unregister: (id) => pages.delete(id),
    baseOps: surfaceOps('stack'),
    request: agentdClient.text.bind(agentdClient),
    lookTarget: async () => {
      if (!context) throw new BridgeFailure('offline', i18n.t('appMain:app.lookUnavailable'));
      return context.lookTarget();
    },
    ...(turnMarks && { marks: turnMarks }),
    feed: feedSource,
    mouseDowns: presses,
    notifier: new SystemNotifier({ supported: () => Notification.isSupported(), create: (c) => new Notification(c),
      notificationPath: (id) => desktop?.source.notificationPath(id) ?? null, openMain: openMainAt, recent: inbox,
      granted: async () => (await helperStatus({ helper, log }))?.notifications === 'granted' }),
    sample: () => placer?.anchorSample() ?? { now: performance.now() / 1000, body: null, bodyAt: null, visual: null, placement: null, dragging: false },
    avatarHidden: () => hostLink?.hidden ?? false,
    frontFullscreen: () => attention?.frontFullscreen ?? false,
    covers: () => (hostLink?.coveredBy ?? []).map((b) => space.rectFromC3(b)),
    reserved: () => collaborationAreas().map(area => area.frame),
    bust: () => {
      const c = (hostLink?.lastPipeline?.render as { camera?: { framing?: unknown; face?: unknown } } | undefined)?.camera;
      const face = c?.face;
      return c?.framing === 'bust' && Array.isArray(face) && face.length === 2 && face.every((x) => typeof x === 'number')
        ? { face: face as [number, number] } : null;
    },
    figure: () => (hostLink ? `${hostLink.currentCharacter ?? ''}/${hostLink.currentAppearance ?? ''}` : null),
    hover: () => {
      const at = pointer(), hidden = hostLink?.hidden ?? false;
      const near = (grow: number) => avatarHovered({
        ...(placer?.hoverSample(at, grow) ?? { hit: false, age: null, dragging: false }), hidden,
        clickThroughAll: hostLink?.clickThroughAll ?? false, switching: hostLink?.characterSwitching ?? false,
        buttonsDown: watchers?.buttonsDown ?? false, lastCursorHit: hostLink?.lastCursorHit ?? false });
      return {
        present: !!hostLink?.connected && !hidden && placer?.anchorSample().body != null,
        within: near,
        hints: (() => {
          const now = performance.now();
          if (now - hoverHints.at >= 1000) Object.assign(hoverHints, { on: peekObject().desktop_hover_hints !== false, at: now });
          return hoverHints.on;
        })(),
      };
    },
    state: desktopState,
    actions: {
      ...interaction?.actions,
      ...(pushToTalk && { talk: (phase: 'start' | 'stop', page: unknown) => pushToTalk.talkFrom(phase, pageContents.get(page as PageSession) ?? null) }),
      ...(collaborate && { collaborate }),
      look: () => { void context?.look(); },
      setHidden: (hidden) => { setAvatarHidden(hidden); },
      pauseObservation: async () => { await observation?.pause(60); },
      resumeObservation: async () => { await observation?.resume(); },
      // 半身 stands on the bottom of her screen again as well.
      resetPosition: () => {
        placer?.resetPosition();
        if (readObject().framing === 'bust') void saveRows({ 'rnd.bustRise': 0 }).then((r) => { if (r.error) log(`bust rise not reset: ${r.error}`); });
      },
      resize: () => { resizeOverlay?.begin(); },
      photo: () => { photoOverlay?.begin(); },
      ...(camera && { adjustCamera: () => { camera.camera.begin(); } }),
      quit: () => app.quit(),
      stopPlay: () => play.stop((m) => hostLink?.send(m) ?? false, hostLink?.capabilities ?? []),
      ...(camera && { pose: (id: string | null) => wheelPose(camera.poses, id) }),
    },
    playSound: () => playAlert(() => shell.beep()),
    openMain: openMainAt,
    present: (token, side, phase) => hostLink?.sendPresent(token, side, phase) ?? false,
    guard: webGuard,
    unread: () => inbox.unread(),
    dockChanged: () => reports?.dockChanged(),
    ringOpened: () => void observation?.load(),
    systemPaused: () => attention?.systemPaused ?? false,
    log: companionLog,
  });
  drops?.desktopReady();
  desktop.start();
  desktop.source.onCount = (n) => menus.pendingApprovalsChanged(n);
  desktop.source.onVoiceDownload = () => void pushToTalk?.download();
  if (agentdState.kind === 'running') desktop.agentd(true);
  if (renderer) showAvatarLoading(renderer.loading);
}

ipcMain.on(BRIDGE_BOOT, (e) => {
  const entry = pages.get(e.sender.id);
  const helperOps = helper?.hello?.ops;
  e.returnValue = entry ? boot(entry.surface, shellPlatform(), Array.isArray(helperOps) ? helperOps as string[] : null,
    hostLink ? (hostLink.connected ? hostLink.capabilities : null) : [], hostLink != null, i18n.language as UiLanguage,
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
  return page && config ? adoptPasted(items, page, join(supportDir, 'pasted')) : [];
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

/** The Mac's app menu, its 前往 by the plug-ins agentd runs with; set again at each start of agentd. Windows gets none, not
 *  Electron's default menu bar: its page keys are the main window's `pageShortcut`. */
function setAppMenu(): void {
  if (!menuBarKeys()) return Menu.setApplicationMenu(null);
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu({ openMain: openMainAt, quit: () => app.quit(), checkUpdates },
    supervisor?.plugins ?? DEFAULT_PLUGINS)));
}

function syncHotkeys(): void {
  if (!config) return;
  const reading = plan().has('reading');
  if (hotkeysInitialized && hotkeysReading === reading) return;
  hotkeys?.stop();
  hotkeysInitialized = true;
  hotkeysReading = reading;
  hotkeys = shellHotkeys({
    argv: process.argv,
    shortcut: { register: (accelerator, pressed) => globalShortcut.register(accelerator, pressed),
      unregister: (accelerator) => globalShortcut.unregister(accelerator) },
    settings: readObject, context: reading ? context : null,
    avatarHidden: () => hostLink?.hidden ?? false, setHidden: (hidden, reason) => { setAvatarHidden(hidden, reason); },
    quickInput: () => desktop && ((first) => desktop!.openQuickInput(first)),
    clickThroughAll: hostLink && { on: () => hostLink.clickThroughAll, set: (on) => {
      hostLink.clickThroughAll = on;
      runtimeChanged();
      desktop?.pushState();
    } },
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
  for (const part of [updater, store, forwarding, diagStream, desktop, hotkeys, camera, weather, cameraOverlay, resizeOverlay, photoOverlay, annotationOverlay,
    cardsOverlay, grantGuide, titleOverlay, placer, watchers, recorders, context]) part?.stop();
  live?.agentd(false);
  endMocapLive();
  media.dispose();
  const controlStopped = stop('computer control', () => control?.stop());
  looks?.stop();
  devReloader?.stop();
  stopCharacterTools();
  const dropMmd = () => stop('mmd scans', async () => {
    if (config) dropMmdScans(supportDir);
  });
  // After the renderer and agentd: Windows refuses to delete a clip the renderer still has open.
  const dropClips = () => stop('generated clips', async () => {
    if (config) rmSync(generatedClipDir(supportDir), { recursive: true, force: true });
  });
  if (!supervisor && !renderer && !helper && !services && activeToolCount() === 0) {
    void dropMmd();
    void dropClips();
    return;
  }
  e.preventDefault();
  stopping = true;
  // Stop active CLI tools in parallel with child shutdown, then clear scan files once no tool holds them open.
  const toolsStopped = stop('tools', () => stopRunningTools());
  void (async () => {
    await stop('renderer', () => renderer?.stop());
    hostLink?.stop();
    await stop('agentd', () => supervisor?.stop());
    await toolsStopped;
    await dropMmd();
    await dropClips();
    await Promise.all([...services?.entries() ?? []].map(([id, s]) => stop(`service ${id}`, () => s.stop())));
    await controlStopped;
    await stop('helper', () => helper?.stop());
    await flushLogs();
    childrenStopped = true;
    app.quit();
  })();
});

void app.whenReady().then(async () => {
  dropOldPasted(supportDir);
  setInterval(() => dropOldPasted(supportDir), 3600_000);
  try {
    if (config) dropMmdScans(supportDir);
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
    void observation?.load();
  });
  setAppMenu();
  runtimeChanged();
  for (const service of services?.values() ?? []) service.start();
  supervisor?.start();
  helper?.start();
  if (config && hostLink) {
    // The placer asks every tick; config.json is read at most four times a second.
    const stay = { on: false, at: -Infinity };
    const p = placer = new AvatarPlacer({
      link: hostLink, supportDir, space: c3Space(screen, screenKeys ?? undefined),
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
    resizeOverlay = new ResizeOverlayWindow(stackOverlay('resize', 'resize', { presses, target: p }));
    photoOverlay = new PhotoOverlayWindow(stackOverlay('photo', 'camera', {
      presses,
      link: linkAvatarHost(hostLink, (hidden) => setAvatarHidden(hidden), { captureDir: CAPTURE_DIR, captureSaved: notifyCaptureSaved }),
      copyCapture: async (file: string) => {
        let png: Buffer;
        try {
          png = readFileSync(join(CAPTURE_DIR, file));
        } catch {
          return false;
        }
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })]);
        return true;
      },
      revealCapture: (file: string) => shell.showItemInFolder(join(CAPTURE_DIR, file)),
    }));
    // A press outside the close buttons belongs to the app under them; one inside a box is also told to agentd.
    const annotationEvent = (event: 'gone' | 'pressed', body: object, text: string) => {
      if (agentdClient) void postAnnotation(`/annotations/${event}`, body, `${event} ${text}`, (path, sent) => agentdClient.request('POST', path, sent), companionLog);
    };
    annotationOverlay = new AnnotationOverlayWindow(stackOverlay('annotate', 'annotate', {
      mayPlace: (w: RawWindow) => live?.mayPlace(w.id, w.pid, { x: w.bounds.x, y: w.bounds.y, width: w.bounds.w, height: w.bounds.h }) ?? true,
      matchPage: (list: Annotation[], previous: Annotation[]) => matchPage(list, previous, live?.pageSurface() ?? null, nativeImage, at => live?.takeLayout(at)),
      makeWindow: () => {
        const win = overlayWindow('annotate');
        win.setContentProtection(true);
        return win;
      },
      helper, helperY: helperYFor(), mainHeight: () => screen.getPrimaryDisplay().bounds.height,
      onGone: (id: string, reason: GoneReason) => annotationEvent('gone', { id, reason }, `id=${id} reason=${reason}`),
      mouseDowns: presses,
      onPressed: (id: string) => annotationEvent('pressed', { id }, `id=${id}`),
    }));
    cardsOverlay = new CardsOverlayWindow(stackOverlay('cards', 'cards', {}));
    const screensChanged = (layout = true) => {
      void screenKeys?.read();
      if (layout) {
        live?.withdraw('display_layout_changed');
        endLiveFollows();
        frames?.stopMotion();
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
  await hostLink?.start();
  if (config && screenKeys && !(await screenKeys.ready(3000, space.screens().map((s) => space.rectToC3(s.frame)), () => placer?.placeAgain()))) {
    appendLog(supportDir, 'placement', 'PLACEMENT no display keys from the helper in 3 s: the launch takes no place per display');
  }
  renderer?.start();
  serve = makeServe();
  if (DEV_WEB !== null) log(`DEV_WEB pages from ${DEV_WEB}`);
  else if (process.argv.includes(DEV_WEB_FLAG)) log(`DEV_WEB ignored: ${CONTENTS !== null ? 'a packaged app' : 'not a loopback http origin'}`);
  protocol.handle(SCHEME, async (request) => {
    const dev = DEV_WEB === null ? null : await devWebResponse(DEV_WEB, request, (url, init) => net.fetch(url, init), log);
    if (dev) return dev;
    return serve ? serve(request.url) : new Response(null, { status: 404 });
  });
  startDesktop();
  if (helper && serve && grantPrompts()) {
    const ask = async <K extends HelperOp>(op: K, params: Record<string, unknown> = {}) => {
      const r = await helper.request(op, params);
      return r.ok ? r.result : null;
    };
    grantGuide = new GrantGuide(stackOverlay('grant', 'camera', {
      workArea: (r: Rectangle) => screen.getDisplayMatching(r).workArea,
      settingsWindow: () => settingsWindowFrom(async (params) => (await ask('windows.list', params))?.windows),
      state: (kind: Parameters<typeof readGrant>[1]) => readGrant({ helper, log }, kind),
      owner: async () => {
        const path = (await ask('permissions.owner'))?.app;
        if (typeof path !== 'string') return null;
        const icon = await nativeImage.createThumbnailFromPath(path, { width: 128, height: 128 }).catch(() => app.getFileIcon(path, { size: 'normal' }));
        return { path, name: basename(path, '.app'), icon };
      },
      drops: privacyListsTakeDrops(process.getSystemVersion()),
    }));
  }
  syncHotkeys();
  mainCtx = opsContext('main');
  ops = new Map([...registry(mainCtx), ['desktop.onState', watchDesktopState],
    ['desktop.action', mainDesktopAction<PageSession>(pushToTalk ? (phase, page) => pushToTalk.talkFrom(phase, pageContents.get(page) ?? null) : undefined,
      collaborate ? (op, options) => collaborate(op, options) : undefined)]]);
  devReloader = devReload({
    devResources: config?.devResources ?? null,
    reloadWeb: () => {
      serve = makeServe();
      for (const [id, p] of pages) if (p.surface !== 'onboarding') webContents.fromId(id)?.reload();
    },
    restartBackend: () => { void supervisor?.restart(); },
    log: companionLog,
  });
  if (looks && hostLink && agentdClient !== null) {
    store?.subscribe(looksCommands({ looks, link: hostLink, post: (path, body) => agentdClient.request('POST', path, body), log: companionLog }));
  }
  if (hostLink && agentdClient !== null) {
    const table = cardTable = new CardTable({ link: hostLink, overlay: () => cardsOverlay,
      character: () => shownCharacter(),
      props: propsFile,
      fromC3: (b) => space.rectFromC3(b),
      post: (path, body) => agentdClient.request('POST', path, body), get: (path) => agentdClient.json('GET', path),
      log: companionLog, notify: (text) => desktop?.notice(text) });
    store?.subscribe(table.feed);
    store?.onReload(() => void table.reload());
  }
  store?.subscribe((e) => inbox.receive(e));
  tray = new Tray(trayIcon(iconBitmap('normal')));
  tray.setToolTip(statusTitle(supportDir, DEFAULT_SUPPORT_DIR));
  // Windows has no title beside the icon; the tooltip (statusTitle) says 测试 there.
  setTrayTitle(tray, () => (config && supportDir !== DEFAULT_SUPPORT_DIR ? i18n.t('appCommon:test') : ''));
  // No context menu on Windows either: with one set Electron shows it itself on a right click.
  const click = (right: boolean, keys: { altKey?: boolean }, bounds: Rectangle) => {
    trayClick(trayClickOf(shellPlatform(), right, keys, bounds), {
      desktop, toPlacement: (b) => space.fromDip(b),
      popUpMenu: () => void savedDevMode().then((devMode) => tray?.popUpContextMenu(Menu.buildFromTemplate(trayContextMenu(shellPlatform(),
        { ...menus.state(), devMode }, { ...menus.ports(), checkUpdates })))),
      log: companionLog,
    });
  };
  tray.on('click', (e, bounds) => click(false, e, bounds));
  tray.on('right-click', (e, bounds) => click(true, e, bounds));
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
    reports?.dockChanged();
  };
  nativeTheme.on('updated', reducedMotionChanged);
  onAccessibilityDisplayChange(systemPreferences, reducedMotionChanged);
  // The main window only for a config error or an empty roster; a first run gets the guide.
  const start = startupWindow({ configError: config === null, characters: blockedStartup === null ? config?.characters.length ?? 0 : 0,
    onboardingDone: config !== null && !guide.firstRun() });
  // A config error takes the front, an empty roster does not.
  if (start.open === 'main') openMainAt(start.route, config === null);
  else if (start.open === 'onboarding') guide.begin();
  void startupCheck.then((damaged) => {
    if (damaged === null) return;
    companionLog(`character ${damaged} unavailable at startup`);
    if (blockedStartup !== null || currentCharacterOf(switcher, hostLink, launched) !== damaged) return;
    blockedStartup = damaged;
    launched = '';
    switcher?.emptied();
    void renderer?.restart();
    void supervisor?.restart();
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
