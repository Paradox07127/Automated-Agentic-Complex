// Electron main process: serves web/dist (from the repo with `--dev-web-server`, the vite dev server's pages) at
// agentic-complex-ui://app/, opens the main window, keeps a tray icon.
import {
  app, BrowserWindow, clipboard, ClipboardItem, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, systemPreferences, net, Notification, powerMonitor, protocol, screen,
  session, shell, Tray, webContents,
  type NativeImage, type Rectangle, type WebContents,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, release } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import routes from '../../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { appearanceOf, applyAppearance, glassSupported, mainWindowGround } from '../common/appearance.ts';
import { type ChildState, firstVoiceLaunch } from '../common/agentd.ts';
import type { Rect as HelperRect } from '../common/attention.ts';
import { boot, BridgeFailure, handle, type Handler, type Reply, type Surface } from '../common/bridge.ts';
import { BRIDGE_BOOT, BRIDGE_INVOKE, FILES_ADOPT, FILES_PASTE, FILES_RELEASE, LANGUAGE_CHANNEL } from '../common/channels.ts';
import { i18n, setCharacterGender } from '../common/i18n.ts';
import { type ActionPlayed, boxContains, type UserFps } from '../common/c3.ts';
import { DesktopPlay, mainDesktopAction } from '../common/desktop-action.ts';
import { avatarHovered } from '../common/desktop-hover.ts';
import { sessionsRoute } from '../common/stack-cards.ts';
import { AVATAR_STAGE_TITLES } from '../common/stack-source.ts';
import type { KeepClearRect } from '../common/keepclear.ts';
import type { Point, Rect } from '../common/placement.ts';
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
import { startupWindow } from '../common/startup.ts';
import { TurnMarks } from '../common/turn-marks.ts';
import { agentdTts, diagTts, diagVoicePids, RuntimeCoordinator, runtimeJson, type VoicePids } from '../common/runtime.ts';
import { current, desktopBubble, desktopHotkeys, firstQuality, gpuDevices, machineQuality, settingValues, stayInPlace } from '../common/settings.ts';
import { type CharacterHold, CharacterSwitch } from '../common/switch.ts';
import { ORIGIN, SCHEME } from '../common/ui.ts';
import { AvatarVisibility } from '../common/visibility-reason.ts';
import { AgentdClient, FeedClient } from './agentd/client.ts';
import { agentdForwarding } from './agentd/forward.ts';
import { AgentStore } from './agentd/store.ts';
import { AgentdSupervisor } from './agentd/supervisor.ts';
import { annotationFeed, AnnotationOverlayWindow } from './annotation-overlay.ts';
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
import { approvalDialogs } from './ops/agentd.ts';
import { bundleBuild } from './ops/app.ts';
import { processUsageReader, resendOverrides } from './ops/avatar.ts';
import { catalogGender, characterArt, danceOn, dropMmdScans, endLiveFollows, importDroppedMotion, mmdScanRoot, shellMmdSync, stopTools as stopCharacterTools } from './ops/character.ts';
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
import type { HelperOp } from './helper/ops.generated.ts';
import { HelperSupervisor } from './helper/supervisor.ts';
import { WorkspaceWatch } from './helper/workspace.ts';
import {
  nodePorts, type PackagedLaunch, packagedConfigPath, packagedContents, preparePackaged, type PreparingView, webRoot,
} from './packaged.ts';
import { AvatarPlacer } from './placement/controller.ts';
import { ResizeOverlayWindow } from './placement/resize-overlay.ts';
import { lastCharacter, nextTraceEpoch, saveLastCharacter } from './placement/store.ts';
import {
  c3Dip, c3Space, c3Transport, captureBounds, displayKeys, grantPrompts, helperExecutable, hideFromDock, makeOverlay, osName, overlayOptions, playAlert, previewAddon, protectOverlays, pythonFlags, raiseOverlays,
  chromiumSwitches, fileFilter, filesOrFolderProperties, forgetLoginItem, helperYFor, insertPageChrome, menuBarKeys, onAccessibilityDisplayChange, openAtLogin,
  pageWindowOptions, picturesFolder, preparingWindowOptions, privacyListsTakeDrops, qualityGpus, helperSharesDisplays, rendererExcludesCapture, setNotificationId, setTrayTitle, shellPlatform, singletonLockHeld, themedTrayIcon, trayImage,
  watchForeground,
} from './platform/index.ts';
import { browserHostPlaces } from './platform/browser.ts';
import { displayCache, placementScale, type PlacementSpace } from './platform/screens.ts';
import { PreviewController, previewFailureRecord } from './preview/controller.ts';
import { loadMotionLibrary } from './preview/library.ts';
import { activeDevice, PipeTransport } from './preview/pipe.ts';
import { macTransport, type PreviewAddon, WindowPreview } from './preview/window.ts';
import { CAPTURE_OFFERS, linkAvatarHost, MOTION_OFFERS } from './renderer/avatar-host.ts';
import { LookThumbs } from './renderer/look-thumbs.ts';
import { HostLink, hostPipePath, hostSocketPath, previewPipePath } from './renderer/link.ts';
import { AvatarLooks, linkSwitchPorts, rememberedLooks } from './renderer/looks.ts';
import { rendererLaunch } from './renderer-launch.ts';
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
import { c3Cursor, currentCharacterOf, handleNudge, handleSettingsChanged, postAnnotation, pagesRoot, savedDevModeReader,
  webMissing } from './wiring.ts';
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
/** Without a composition lock there is no agentd component to take the launcher from. */
const LAUNCHER = resolve(import.meta.dirname, '../../Resources/agentd_launcher.py');
/** The repo's app/, under which the platform helper is built. */
const APP_DIR = resolve(import.meta.dirname, '../..');

/** For the polls that only look at a few flags: the cached object itself, frozen (ConfigStore.peek). */
const readSaved = (path: string) => configStore.peek(path);
const peekObject = (path: string) => configStore.peek(path) ?? {};
const readObject = (path: string) => configStore.read(path) ?? {};
/** The settings as they resolve now; `packed` is the update channel this build was packed for. */
const settingsNow = (packed: UpdateChannel = 'stable') => current(settingValues(readObject(configPath)), null, shellPlatform(), {}, packed).values;

/** The app bundle's `Resources`; a packaged app has `distribution.json` there (packaged.ts). */
const RESOURCES = process.resourcesPath;
const CONTENTS = packagedContents(RESOURCES);
/** The Velopack channel the build was packed with (`osx-arm64-stable`); null in a dev run. */
const PACKED_CHANNEL = packedChannel(dirname(process.execPath));
/** 更新渠道 while none is saved. */
const PACKED_UPDATE_CHANNEL: UpdateChannel = PACKED_CHANNEL?.endsWith('-beta') ? 'beta' : 'stable';
/** The card table's props package the renderer is launched with and the table opens; null while there is none. */
const propsFile = () => propsPackage({ contents: CONTENTS, resources: RESOURCES, repo: resolve(import.meta.dirname, '../../..'), env: process.env });
const PYTHON_FLAGS = pythonFlags(CONTENTS !== null);
/** The vite dev server the pages come from; never for a packaged app. */
const DEV_WEB = devWebServer(process.argv, CONTENTS !== null);
/** The served root with DEV_WEB: only `art/` and `characters/` are read under it. */
const WEB_SRC = resolve(import.meta.dirname, '../../../web');

/** 开发者模式 as the pages saved it, from any live page of ours. */
const savedDevMode = savedDevModeReader({
  pages: () => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.session === session.defaultSession && w.getURL().startsWith(`${ORIGIN}/`)),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  packaged: CONTENTS !== null,
  log: (line) => appendLog(supportDir, 'companion', line),
});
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
/** Where the renderer writes `photo.capture`'s files. */
const CAPTURE_DIR = join(picturesFolder(app), 'Agentic Complex');
// Chromium's profile stays with the support dir, so a `--config` run touches nothing of the installed app.
app.setPath('userData', join(supportDir, 'electron'));
for (const name of chromiumSwitches()) app.commandLine.appendSwitch(name);
/** Resolved at the end of the start-up in app.whenReady below. */
let started = () => {};
const shellStarted = new Promise<void>((resolve) => { started = resolve; });
// One instance per support dir, taken before the packaged launch writes anything; a later launch shows the main window.
if (!singleInstance({ requestLock: () => app.requestSingleInstanceLock(),
  on: (event, listener) => app.on(event as 'second-instance', listener),
  ready: shellStarted, showMain: () => mainOpener.open(true), pid: process.pid, appPath: app.getAppPath(),
  log: (line) => appendLog(supportDir, 'companion', line), freeBytes: () => diskFreeBytes(app.getPath('userData')),
  language: () => uiLanguage(readObject(configPath).ui_language, app.getPreferredSystemLanguages()),
  lockHeld: () => singletonLockHeld(app.getPath('userData')), alert: (title, detail) => dialog.showErrorBox(title, detail) })) process.exit(0);
// Sole instance for this support dir: now safe to apply any downloaded update waiting for next launch.
if (velopackFailure === null && !explicitConfig) {
  velopackFailure = await velopackStartup(undefined, undefined, true);
}
appendLog(supportDir, 'companion', `STARTED pid=${process.pid} app=${app.getAppPath()} config=${configPath}`);
if (velopackFailure !== null) appendLog(supportDir, 'companion', `velopack startup failed: ${velopackFailure}`);
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
/** The GPU process has reported its device: the Windows preview checks the renderer's adapter against it. */
const gpuReported = new Promise<void>((resolve) => app.once('gpu-info-update', () => resolve()));
// The tray keeps the app running with no window open.
app.on('window-all-closed', () => {});

/** 正在准备角色资源 while a packaged launch prepares: one line in a small frameless window, without the bridge. */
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
      reloadOnceGone(win, url, (line) => appendLog(supportDir, 'companion', `preparing window ${line}`));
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
/** 界面语言: config.json's `ui_language`, or the first of the system's languages the app has. */
const uiLanguageNow = (): UiLanguage => uiLanguage(readObject(configPath).ui_language, app.getPreferredSystemLanguages());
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
/** The packaged launch's components, resolved again at each agentd restart. */
let composition: Composition | null = packaged?.composition ?? null;
/** `c` with the components resolved again, so an install or removal in the component store takes effect at agentd's restart. */
function recompose(c: Config): Config {
  if (packaged === null) return c;
  const platform = shellPlatform(), log = (line: string) => appendLog(c.supportDir, 'companion', line);
  try {
    composition = prepareComponents({ resources: RESOURCES, platform, store: componentStoreDir(c.agentdStateDir, platform), log });
  } catch (e) {
    log(`components not resolved again: ${errorText(e)}`);
    return c;
  }
  return composedConfig(c, composition);
}
/** `app.runtime`; `runtimeChanged` sends it what this shell reads of its parts. */
const runtime = new RuntimeCoordinator(Date.now);
const runtimeEvents = new PushSource('runtime');
runtime.observe((s) => runtimeEvents.send(runtimeJson(s)));
let config: Config | null = null;
let blockedStartup: string | null = null;
let activatingRendererRole: string | null = null;
let activatingAgentdRole: string | null = null;

/** `character_tool startup` on `c`'s python. */
const startupTool = (c: Config) => (args: string[]) =>
  runAgentdTool(c.python, PYTHON_FLAGS, c.agentdDir, 'character_tool.py', args, undefined, AbortSignal.timeout(20_000));

function childCharacter(c: Config): string {
  return blockedStartup === null ? launchCharacter(c, lastCharacter(c.supportDir)) : '';
}

try {
  if (bootstrapError !== null) throw bootstrapError;
  config = loadConfig(configPath);
  const support = config.supportDir;
  const selected = startupCharacter(config, lastCharacter(support));
  blockedStartup = await blockedStartupRole(config, selected, startupTool(config), (line) => appendLog(support, 'companion', line));
  if (blockedStartup !== null) appendLog(support, 'companion', `character ${selected} unavailable at startup`);
} catch (e) {
  config = null;
  appendLog(supportDir, 'companion', `ERROR config ${errorText(e)}`);
  runtime.send({ kind: 'configError', error: errorText(e) });
}
let agentdState: ChildState = { kind: 'stopped' };
/** connections.tts.processes of the current agentd run's latest /diag/state read; null before one. */
let voicePids: VoicePids | null = null;
let helperState: ChildState = { kind: 'stopped' };
let rendererState: ChildState = (config && rendererPreflight(config)) ?? { kind: 'stopped' };
const launched = config ? childCharacter(config) : '';

const transport = c3Transport();
const runtimePath = config ? join(config.agentdStateDir, 'ui-runtime.json') : null;
const agentdClient = runtimePath === null ? null : new AgentdClient(runtimePath);
/** The link's trace, behavior receipts and motion requests on their way to agentd. */
const forwarding = agentdClient === null ? null : (() => {
  const client = agentdClient;
  return agentdForwarding({
    epoch: Date.now(),
    post: agentdPost(client),
    log: (line) => appendLog(config!.supportDir, 'hostlink', `HOSTLINK ${line}`),
    agentdRunning: () => agentdState.kind === 'running',
  });
})();
/** The T1 marks of the lines 快速输入, 按住说话 and the main window hand to agentd. */
const turnMarks = forwarding && new TurnMarks(forwarding.mark);
/** Made at the first cursor sample, after the app is ready. */
let cursorSpace: PlacementSpace | null = null;
/** Placement units per point on the display under `p` (placement space), else on the main one. */
function unitAt(p: Point): number {
  const screens = (cursorSpace ??= c3Space(screen)).screens(), on = screens.find((s) => boxContains(s.frame, p)) ?? screens[0];
  return on ? placementScale(on.frame, c3Dip(screen)) : 1;
}
const surfaceOptions = surfaceLinkOptions(process.argv, (e) => watchers?.track(e));
/** What the link reports to agentd beside trace and receipts (renderer/reports.ts). */
const reports = config && agentdClient !== null ? rendererReports({
  agentd: agentdClient, agentdRunning: () => agentdState.kind === 'running', settings: () => readObject(configPath),
  dockOpen: () => desktop?.holdsWalks ?? false, reducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
  log: (line) => appendLog(config!.supportDir, 'hostlink', `HOSTLINK ${line}`),
  companionLog: (line) => appendLog(config!.supportDir, 'companion', line),
  stroke: (token) => desktop?.stroke(token),
  playbackChanged: () => desktop?.pushState(),
  capabilitiesDelivered: () => forwarding?.bodyStateAgain(),
}) : null;
/** What is dropped on her or handed over from the clipboard, on its way to the cards. */
const drops = config && new DropHandover({
  desktop: () => desktop && { addDrop: (items, truncated) => desktop!.source.addDrop(items, truncated), notice: (text) => desktop!.notice(text) },
  importMotion: (files) => importDroppedMotion(mainCtx!, files),
  dance: (paths) => opsDance(mainCtx!, openMainAt)(paths),
  log: (line) => appendLog(config!.supportDir, 'hostlink', `HOSTLINK ${line}`),
});
const hostLink = config && new HostLink({
  path: transport === 'pipe' ? hostPipePath(config.supportDir) : hostSocketPath(config.supportDir, process.getuid?.() ?? 0),
  transport, pid: process.pid, build: { version: app.getVersion(), git: (typeof AAC_BUILD_GIT === 'string' && AAC_BUILD_GIT) || 'unknown' },
  defaultCharacter: () => activatingRendererRole ?? (childCharacter(config) || null),
  cursor: () => c3Cursor(cursorSpace ??= c3Space(screen), screen.getCursorScreenPoint()),
  // Annotated: `watchers` is made from this link, so its type cannot come from here.
  buttonsDown: (): boolean => watchers?.buttonsDown ?? false,
  traceEpoch: () => nextTraceEpoch(config!.supportDir),
  recordError: (e) => recordError(config!.supportDir, e),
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
  log: (line) => appendLog(config!.supportDir, 'hostlink', `HOSTLINK ${line}`),
  remembered: config ? rememberedLooks(config.supportDir, configPath) : undefined,
  ...surfaceOptions,
  offers: [...(surfaceOptions.offers ?? []), ...MOTION_OFFERS, ...CAPTURE_OFFERS, ...CAMERA_OFFERS, 'live_pose', 'room_switch', 'capture_looks'],
});
if (reports) hostLink?.on(reports.linkEvent);
if (forwarding) hostLink?.on((e) => { if (e.kind === 'lost') forwarding.linkLost(); });
// The stored motion overrides again on each list she sends.
if (config && hostLink) hostLink.on((e) => resendOverrides(hostLink, configPath, e, (line) => appendLog(config!.supportDir, 'hostlink', `HOSTLINK ${line}`)));
/** Her appearance, layers, action switches and mod settings, remembered in state.json and config.json. */
const looks = config && hostLink && new AvatarLooks({ link: hostLink, supportDir: config.supportDir, configPath,
  log: (line) => appendLog(config!.supportDir, 'companion', line) });
looks?.start();
/** The wardrobe's pictures of her looks, drawn by the renderer apart from the desktop. */
const lookThumbs = config && hostLink && new LookThumbs({ dir: join(config.supportDir, 'look-thumbs'), link: hostLink,
  log: (line) => appendLog(config!.supportDir, 'companion', line) });
/** The 天气 rows onto the desktop renderer. */
const weather = config && hostLink && new WeatherDriver({ link: hostLink,
  settings: () => readObject(configPath),
  log: (line) => appendLog(config!.supportDir, 'hostlink', `HOSTLINK ${line}`) });
/** The gesture camera, the conversation close-up and the poses (camera/shell.ts). */
/** 调整镜头's window, kept to end it at quit. */
let cameraOverlay: CameraOverlayWindow | null = null;
const camera = config && hostLink && shellCamera({ link: hostLink, configPath, avatarPid: () => renderer?.pid,
  save: (values) => saveSettings(configPath, values), settingsChanged: (keys) => settingsChanges.changed(keys),
  restartAvatar: () => { void renderer?.restart(); },
  // HostLink.avatarFigureFrame: her visual rect, else her body's, else her hit capsules' box; none without them.
  figure: () => {
    const s = placer?.anchorSample(), r = c3Rect(s?.visual ?? s?.body ?? null);
    return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : hostLink.avatarBodyBox;
  },
  // Made now, used at the first 调整镜头: what it reads is defined further down.
  overlay: (target) => cameraOverlay = new CameraOverlayWindow({
    url: `${ORIGIN}/stack.html#/camera`,
    makeWindow: () => {
      const win = new BrowserWindow({ ...overlayOptions(), width: 100, height: 100,
        webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false } });
      makeOverlay(win, 'camera', macAddon);
      guardWebContents(win.webContents, 'stack', webGuard);
      return win;
    },
    toDip: (r) => c3Dip(screen)(r), fromC3: (b) => (cursorSpace ??= c3Space(screen)).rectFromC3(b),
    screens: () => (cursorSpace ??= c3Space(screen)).screens(), cursor: () => screen.getCursorScreenPoint(),
    presses: (listener) => watchers?.onMouseDown(listener) ?? (() => {}),
    register: (contents, page, panelOps) => pages.set(contents.id, { surface: 'stack', page, ops: panelOps }),
    unregister: (id) => pages.delete(id),
    get baseOps() { return overlayOps('camera'); },
    camera: target,
  }),
  log: (line) => appendLog(config!.supportDir, 'companion', line) });
/** What the user plays on her, for the desktop wheel's 停止; the panels hear each change. */
const play = new DesktopPlay();
hostLink?.on((e) => {
  const changed = e.kind === 'lost' ? play.lost() : e.kind === 'message' && e.message.type === 'action_played' && play.played(e.message as ActionPlayed);
  // The wheel's 拍照 follows her hello's `capture`.
  if (changed || e.kind === 'hello' || e.kind === 'lost') desktop?.pushState();
});
/** Made once the app is ready: Electron's `screen` is not there before. */
let placer: AvatarPlacer | null = null;
/** 调整大小's window, kept to end it at quit. */
let resizeOverlay: ResizeOverlayWindow | null = null;
/** 拍照's window, kept to end it at quit. */
let photoOverlay: PhotoOverlayWindow | null = null;
/** Her annotations' window, kept to end it at quit and when she hides. */
let annotationOverlay: AnnotationOverlayWindow | null = null;
/** 桌面打牌's window, kept to end it at quit. */
let cardsOverlay: CardsOverlayWindow | null = null;
/** agentd's card table room, relayed to the renderer with the cards overlay over it. */
let cardTable: CardTable | null = null;
/** Her annotations from `/feed` and the windows they point at, taken down when she hides and when agentd stops. */
const annotations = annotationFeed({ hidden: () => hostLink?.hidden === true, overlay: () => annotationOverlay,
  point: (ids) => watchers?.point(ids), log: (line) => appendLog(config!.supportDir, 'companion', line) });
/** 拖进系统设置's window (macOS with the helper), kept to end it at quit. */
let grantGuide: GrantGuide | null = null;
const renderer = config && new RendererSupervisor({
  config, reload: () => loadConfig(configPath), settings: () => readObject(configPath), state: () => readObject(join(config!.supportDir, 'state.json')),
  // The last character a switch remembered, as at the app's launch.
  character: () => activatingRendererRole ?? childCharacter(config!),
  placement: (character) => placer?.launchPlacement(character) ?? null, link: hostLink,
  captureDir: CAPTURE_DIR, platform: shellPlatform(), previewRendezvous: () => addon?.rendezvous() ?? undefined, props: propsFile,
  onStatus: (state) => {
    rendererState = state;
    syncAttentionDemand();
    runtimeChanged();
  },
  onLoading: (loading) => showAvatarLoading(loading),
});
const rendererStart = rendererLaunch(renderer);
// The watchdog's kill goes to the process whose hello it watched.
hostLink?.on((e) => { if (e.kind === 'watchdog' && e.pid === renderer?.pid) renderer.kill(e.reason); });
/** The `services` the shell runs a process for (`ssh`, `local`); the others start nothing. */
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
    appendLog(supportDir, 'companion', `restart ${what}: config.json unreadable: ${errorText(e)}`);
    return;
  }
  for (const [id, service] of services) {
    if (only === 'changed') void service.restartIfChanged(fresh);
    else if (only === undefined || id === only) void service.restart(fresh);
  }
}
/** This app run asked agentd for the first launch's 语音. */
let voiceAsked = false;
const supervisor = config && new AgentdSupervisor({
  config, reload: () => recompose(loadConfig(configPath)), launcherScript: config.agentdLauncher ?? LAUNCHER, pythonFlags: PYTHON_FLAGS,
  ...(packaged?.composition.hostRequires.C6 !== undefined && { c6Contract: packaged.composition.hostRequires.C6 }),
  // A packaged build's catalog is its release's.
  ...(CONTENTS !== null && typeof AAC_UPDATE_REPO === 'string'
    && { componentIndex: `${AAC_UPDATE_REPO}/releases/latest/download/components-index.json` }),
  // Read at each start: a switch or the first import changes it.
  character: (c) => activatingAgentdRole ?? childCharacter(c),
  privacyConfigPath: configPath, uiLanguage: uiLanguageNow, resolveProxy: (url) => session.defaultSession.resolveProxy(url), onStatus: (state) => {
    agentdState = state;
    // Another run or none: its voice engine's pids are no longer known.
    voicePids = null;
    runtimeChanged();
    // Before agentd first runs there is no ui-runtime.json; connecting earlier only grows the reconnect backoff.
    if (state.kind === 'running') {
      setAppMenu();
      // A `--config` run may point the browsers at itself (its pages need them) and never removes the installed app's registration.
      if (!explicitConfig || supervisor!.plugins.screen_awareness) void syncBrowserHost(supervisor!.plugins.screen_awareness, { supportDir: config.supportDir, agentdStateDir: config.agentdStateDir,
        python: config.python, pythonFlags: PYTHON_FLAGS, script: resolve(config.agentdDir, '..', 'browser', 'native_host.py'),
        ...browserHostPlaces(), platform: shellPlatform(), log: (line) => appendLog(config.supportDir, 'companion', line) });
      store?.start();
      void seedTts(state);
      rendererStart.agentdRunning();
      // Ready once the character is read, for this run only.
      const ready = blockedStartup === null ? switcher?.agentdReady() : Promise.resolve();
      void ready?.then(() => {
        if (agentdState !== state) return;
        runtime.send({ kind: 'agentdReady' });
        pushToTalk?.refreshLocale();
      });
      // The main window is made hidden only after start-up and agentd's first read, so its page load takes no time from them.
      void Promise.all([ready, shellStarted]).then(() => mainOpener.prepare());
      void observation?.load().then(() => menus.refreshIcon());
      reports?.agentdReady();
      if (hotkeysInitialized) syncHotkeys();
      // A first launch: 语音 by whether her voice would be slow on this machine, asked once per app run; a change restarts agentd and its services.
      if (!voiceAsked && agentdClient) {
        voiceAsked = true;
        void firstVoiceLaunch({ agentd: agentdClient, read: () => readObject(configPath), save: (values) => saveSettings(configPath, values) }).then((on) => {
          if (on === null) return;
          log(`first launch voice ${on ? 'on' : 'off: her voice would be slow on this machine'}`);
          settingsChanges.changed(['plugins.voice']);
          if (on !== supervisor!.plugins.voice) agentdRestart!.restart(false);
        }, (e) => log(`first launch voice not set: ${errorText(e)}`));
      }
    }
    desktop?.agentd(state.kind === 'running');
    if (state.kind !== 'running') annotations.clear();
    // No 按住说话 while the character switches.
    const voiceOn = state.kind === 'running' && !switcher?.busy && plan().has('pushToTalk');
    pushToTalk?.agentd(voiceOn);
    hotkeys?.talk(voiceOn && pushToTalk !== null);
    desktop?.pushState();  // pips.voice follows agentd(voiceOn); runtimeChanged() above pushed the state before it
    syncAttentionDemand();
    // The context capture after the attention sampler.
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
/** The preview's transport to the renderer. */
const addon: PreviewAddon | null = nativeAddon === null ? null : 'mac' in nativeAddon ? macTransport(nativeAddon.mac) : new PipeTransport({
  addon: nativeAddon.pipe, name: previewPipePath(config!.supportDir, process.pid), log: (line) => log(line),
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
/** The character page's live preview; none without a renderer link or the preview's rendezvous. */
const preview = (() => {
  const service = addon?.rendezvous() ?? null;
  if (!config || !hostLink || !addon || service === null) return null;
  const catalog = config.characterCatalog;
  return new PreviewController({
    view: new WindowPreview({ addon, service, platform: shellPlatform(), window: () => mainWindow, log: (line) => log(line) }),
    avatar: () => ({ character: blockedStartup === null ? currentCharacterOf(switcher, hostLink, launched) : null, appearance: hostLink.currentAppearance,
      hiddenLayers: hostLink.hiddenLayers }),
    library: async (id) => (catalog ? loadMotionLibrary(catalog, id, shellPlatform()) : null),
    modSettings: (id) => looks?.modSettings(id) ?? {},
    renderArgs: () => [...lookArguments(readObject(configPath)), '--agentic-complex-scene-stage', 'charinfo'],
  });
})();
/** The renderer restart after a package write; the preview keeps each action's old bundle until told. */
const restartAfterPackageChange = () => { void renderer?.restart(); preview?.packagesChanged(); };
/** The character switch over the renderer link and agentd. */
const switcher = config && hostLink && (() => {
  const client = agentdClient;
  const sw = new CharacterSwitch(linkSwitchPorts({
    link: hostLink, supportDir: config.supportDir, agentd: client,
    agentdRunning: () => agentdState.kind === 'running', restartAvatar: () => { void renderer?.restart(); },
    renderable: (id) => !hostLink.hidden && config!.characters.find((c) => c.id === id)?.renderEnabled !== false,
    known: (id) => config!.characters.some((c) => c.id === id),
    log: (line) => appendLog(config!.supportDir, 'companion', line),
  }));
  hostLink.on((e) => { if (e.kind === 'character' && blockedStartup === null) sw.avatar(e.event); });
  return sw;
})();
/** The packages the renderer said it did not load, which character.list marks. */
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
  const support = config.supportDir;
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
        saveLastCharacter(support, id);
        return lastCharacter(support) === id;
      },
      log: (line) => appendLog(support, 'companion', line),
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
    appendLog(support, 'companion', `character recovery ${id}: ${errorText(error)}`);
    return { ok: false as const, stage: 'prepare' as const, reason: 'load_failed' };
  } finally {
    activatingAgentdRole = null;
    activatingRendererRole = null;
    if (!owner) hold.release();
  }
}
/** The shared MMD library baked into each new current character. */
const mmdSync = config?.characterCatalog && hostLink && switcher ? shellMmdSync({
  catalog: config.characterCatalog,
  runTool: (script, args, progress, signal) => runAgentdTool(config!.python, PYTHON_FLAGS, config!.agentdDir, script, args, progress, signal),
  reload: () => reloadAvatar({ switcher, supervisor: { restartAvatar: restartAfterPackageChange },
    log: (line) => appendLog(config!.supportDir, 'companion', line) }, hostLink),
  current: () => switcher.current,
  log: (line) => appendLog(config!.supportDir, 'companion', `AVATAR ${line}`),
}) : null;
/** 雷霆大字's window (title/overlay.ts) at each completed switch; its BrowserWindow is made at each title. */
const titleOverlay = config && new TitleOverlay({
  url: `${ORIGIN}/stack.html#/title`,
  makeWindow: () => {
    const win = new BrowserWindow({ ...overlayOptions(), width: 100, height: 100,
      webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false } });
    makeOverlay(win, 'title', macAddon);
    guardWebContents(win.webContents, 'stack', webGuard);
    reloadOnceGone(win, `${ORIGIN}/stack.html#/title`, (line) => appendLog(config.supportDir, 'companion', `title window ${line}`));
    return win;
  },
  toDip: (r) => c3Dip(screen)(r),
  screen: () => titleScreen(placer?.currentScreen() ?? null, (cursorSpace ??= c3Space(screen)).screens()),
  names: (id) => (config.characterCatalog ? titleNames(config.characterCatalog, id) : null)
    ?? { name: config.characters.find((c) => c.id === id)?.name ?? id, en: '' },
  enabled: () => readObject(configPath).switch_title !== false,
  log: (line) => appendLog(config!.supportDir, 'companion', line),
});
/** zh-Hans text's pronoun of the current character (common/i18n.ts). */
const followGender = (id: string | null) => setCharacterGender(config?.characterCatalog && id ? catalogGender(config.characterCatalog, id) : undefined);
followGender(launched || null);
if (switcher) {
  switcher.onChange = (view) => {
    if (!view.switching) followGender(view.current);
    runtime.send({ kind: 'character', view });
    titleOverlay?.view(view);
    // A dance library is baked into the new character only while 舞蹈 is on.
    if (danceOn({ config: { path: configPath } })) void mmdSync?.sync.follow(view.current);
    const voiceOn = agentdState.kind === 'running' && !view.switching && plan().has('pushToTalk');
    pushToTalk?.agentd(voiceOn);
    hotkeys?.talk(voiceOn && pushToTalk !== null);
    menus.refreshIcon();
    desktop?.pushState();
  };
}
const store = runtimePath === null ? null : new AgentStore(runtimePath, undefined, (line) => appendLog(config!.supportDir, 'companion', line));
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
    appendLog(config!.supportDir, 'companion', `tts state: /diag/state failed: ${errorText(e)}`);
  }
}
store?.subscribe((e) => turnMarks?.feed(e));
store?.subscribe((e) => void handleNudge(e, hostLink, helper, { helperY: helperYFor(), mainHeight: () => screen.getPrimaryDisplay().bounds.height },
  (line) => appendLog(config!.supportDir, 'companion', line)));
store?.subscribe(annotations.receive);
store?.subscribe(approvalDialogs.receive);
store?.subscribe((e) => handleSettingsChanged(e, settingsKeysChanged));
function settingsKeysChanged(keys: string[]): void {
  settingsChanges.changed(keys);
  if (keys.includes('reply_language') || keys.includes('ui_language')) pushToTalk?.refreshLocale();
  if (keys.includes('plugins.dance') && !danceOn({ config: { path: configPath } })) mmdSync?.sync.cancel();
}
const sharedBlacklist = config && (!process.argv.includes('--no-attention') || process.argv.includes('--control'))
  ? new BlacklistFile(join(config.agentdStateDir, 'blacklist.json'), (e) => recordError(config?.supportDir ?? supportDir, e)).watch()
  : null;
let axWatch: AxWatchMux | null = null;
let workspaceWatch: WorkspaceWatch | null = null;
/** The C12 platform helper; the ops reach it through `OpsContext.helper`. */
const helper = config && new HelperSupervisor({
  executable: helperExecutable(APP_DIR, undefined, CONTENTS), supportDir: config.supportDir, clientVersion: app.getVersion(),
  ownPids: () => [process.pid, renderer?.pid].filter((pid): pid is number => pid !== undefined),
  onStatus: (state) => {
    helperState = state;
    if (state.kind === 'running') void screenKeys?.read();
    axWatch?.helper(state.kind === 'running');
    pushToTalk?.helper(state.kind === 'running');
    attention?.helper(state.kind === 'running');
    watchers?.helper(state.kind === 'running');
    recorders?.helper(state.kind === 'running');
    context?.helper(state.kind === 'running');
    live?.helper(state.kind === 'running');
    control?.helper(state.kind === 'running');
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
/** Windows: the displays' keys in the placement files, from the helper (screens.ts DisplayKeys); null on macOS. */
const screenKeys = config && helper && displayKeys((op) => helper.request(op), (line) => appendLog(config.supportDir, 'placement', line));
axWatch = helper && !process.argv.includes('--no-attention') ? new AxWatchMux(helper) : null;
workspaceWatch = helper && !process.argv.includes('--no-attention') ? new WorkspaceWatch(helper) : null;
/** The status monitor's CPU and memory readings, shared across surfaces via `ac-helper` when running. */
const processUsage = helper ? processUsageReader(helper) : null;
const cpuSeconds = processUsage?.cpuSeconds ?? null;
const processHistory = new ProcessHistory();

/** A test run's switch: push-to-talk is left out, so the helper registers no key and opens no microphone. */
const noPushToTalk = process.argv.includes('--no-push-to-talk');
/** `voice.onTrial`'s values for the guide's voice step. */
const voiceTrials = new PushSource('trial', { replay: false });
/** 按住说话 over the helper. */
const pushToTalk = config && helper && agentdClient !== null && !noPushToTalk ? (() => {
  const client = agentdClient;
  const hotkey = readObject(configPath).voice_hotkey;
  return new PushToTalk(typeof hotkey === 'string' ? hotkey : current({}, null, shellPlatform()).values.voice_hotkey as string, {
    helper,
    platform: shellPlatform(),
    sharedVoice: () => collaboration?.press() ?? null,
    onDockEnd: () => desktop?.endDockTalk(),
    onAvailability: () => collaboration?.syncVoice(),
    agentd: client.text.bind(client),
    ...(turnMarks && { marks: turnMarks }),
    stopSpeech: (generation) => { hostLink?.stopSpeech(generation); },
    onHint: (hint) => {
      desktop?.source.setVoiceHint(hint);
      menus.refreshIcon();
    },
    onTrial: (trial) => voiceTrials.send(trial),
    escape: {
      hold: (pressed) => {
        if (!globalShortcut.register('Escape', pressed)) appendLog(config!.supportDir, 'companion', 'VOICE escape_failed');
      },
      release: () => globalShortcut.unregister('Escape'),
    },
    locale: () => replyLocale(client.json.bind(client), i18n.language as UiLanguage),
    micDevice: () => settingsNow().mic_device as string,
    frontWindow: (): Promise<LookWindow | null> => voiceFrontWindow((supervisor?.plugins ?? DEFAULT_PLUGINS).screen_reading,
      attention?.reading ?? false, attention?.lastSample ?? null, helper.pid === undefined ? [process.pid] : [process.pid, helper.pid],
      async () => attention?.frontNow() ?? null),
    now: Date.now,
    after: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    log: (line) => appendLog(config!.supportDir, 'companion', line),
    notify: (title, body) => new Notification({ title, body }).show(),
    refused: (kept) => {
      if (kept !== null) {
        try {
          saveSettings(configPath, { voice_hotkey: kept });
        } catch (e) {
          appendLog(config!.supportDir, 'companion', `VOICE kept hotkey not saved: ${errorText(e)}`);
        }
      }
      settingsChanges.changed(['voice_hotkey']);
    },
    savedHotkey: () => readObject(configPath).voice_hotkey,
  });
})() : null;
let collaborating = false;
let mocapLiveActive = false;
let mocapLiveEndedAt = 0;
/** AttentionSampler over the helper; none with `--no-attention`. */
const attention = config && helper && agentdClient !== null && workspaceWatch && axWatch && sharedBlacklist ? shellAttention({
  argv: process.argv, helper, workspace: workspaceWatch, axWatch,
  blacklist: sharedBlacklist, agentd: agentdClient,
  settings: () => peekObject(configPath), plan, media: attentionMediaNeeded,
  ownPids: () => (helper.pid === undefined ? [process.pid] : [process.pid, helper.pid]),
  userSpeaking: () => pushToTalk?.held ?? null,
  log: (line) => appendLog(config!.supportDir, 'companion', line),
  // The renderer's only pause for lock and sleep.
  onSystemPaused: (paused) => {
    if (paused) { endLiveFollows(); frames?.stopMotion(); }
    hostLink?.setSystemPaused(paused);
    desktop?.systemPausedChanged();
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

/** Ends the live follow when its page is gone: no picture is taken and no pose reaches her after this. */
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
/** The surfaces and giving way over the helper (src/main/attention/watchers.ts), whatever the plug-ins; none with
 *  `--no-attention`. */
const watchers = config && hostLink && helper && workspaceWatch ? shellWatchers({
  argv: process.argv, platform: shellPlatform(), helper, workspace: workspaceWatch, link: hostLink, saved: () => readSaved(configPath),
  cursor: () => c3Cursor(cursorSpace ??= c3Space(screen), screen.getCursorScreenPoint()),
  unitAt: (p) => unitAt((cursorSpace ??= c3Space(screen)).pointFromC3(p)),
  ownPids: () => (helper.pid === undefined ? [process.pid] : [process.pid, helper.pid]),
  attention: () => attention,
  keyIdle: readKeyIdle,
  // Not posted before agentd runs: the scene heartbeat sends the latest one then.
  windowScene: async (seq, scene) => sceneClient && agentdState.kind === 'running'
    ? agentdPost(sceneClient)('/behavior/window_scene', { session: sceneSession, seq, scene }) : { status: 0, body: null },
  avatarHidden: () => hostLink.hidden, setHidden: (hidden, reason) => { setAvatarHidden(hidden, reason); },
  log: (line) => appendLog(config!.supportDir, 'companion', line),
  linkLog: (line) => appendLog(config!.supportDir, 'hostlink', line),
}) : null;
/** The activity and timeline recorders (src/main/attention/watchers.ts), each running while agentd runs with its subsystem in
 *  the plan; none with `--no-attention`. */
const recorders = config && helper && agentdClient !== null && workspaceWatch && axWatch && sharedBlacklist ? shellRecorders({
  argv: process.argv, helper, axWatch, workspace: workspaceWatch, blacklist: sharedBlacklist, agentd: agentdClient,
  saved: () => readSaved(configPath), ownPids: () => (helper.pid === undefined ? [process.pid] : [process.pid, helper.pid]), plan,
  attention: () => attention,
  log: (line) => appendLog(config!.supportDir, 'companion', line),
}) : null;
/** ContextCapturer over the helper (src/main/context/shell.ts), running while agentd runs with `context` in the plan; none
 *  with `--no-attention`. */
const context = config && helper && agentdClient !== null && axWatch && sharedBlacklist ? shellContext({
  argv: process.argv, helper, axWatch, blacklist: sharedBlacklist, agentd: agentdClient, plan,
  settings: () => readObject(configPath), attention: () => attention, refreshAttention: () => attention?.refresh(),
  ownPids: () => (helper.pid === undefined ? [process.pid] : [process.pid, helper.pid]),
  log: (line) => appendLog(config!.supportDir, 'companion', line),
  onLook: lookReceipt(() => desktop),
}) : null;
// ContextCapturer.attach: agentd's `request`s come over the app's one `/feed` connection.
store?.subscribe((e) => context?.feed(e));
const collaboration: CollaborationPanel | null = agentdClient && new CollaborationPanel(PRELOAD, agentdClient, macAddon, () => {
  if (!collaboration?.voiceSelected()) pushToTalk?.endSharing();
  desktop?.pushState();
}, () => !!pushToTalk?.canShare, helper ? () => focusClear(helper) : undefined, () => {
  const sample = placer?.anchorSample(), body = sample?.visual ?? sample?.body;
  return [...(body ? [body] : []), ...desktop?.visibleCards() ?? []].map(c3Dip(screen));
}, {
  log: message => { if (config) appendLog(config.supportDir, 'companion', 'LIVE panel ' + message); },
  draftTarget: () => live?.draftTarget() ?? null,
  dictation: helper && config && !noPushToTalk ? {
    request: (op, data, signal) => helper.request(op, data, signal),
    locale: () => replyLocale(agentdClient.json.bind(agentdClient), i18n.language as UiLanguage),
    device: () => settingsNow().mic_device as string,
    missing: (locale, model) => pushToTalk?.offerModel(locale, model),
  } : undefined,
  // The saved scope, not the ended session's.
  restart: async (_scope, options) => { await collaborate?.('start', options); },
  withdraw: () => live?.panelEndFailed(),
});

function collaborationAreas(space: ReturnType<typeof c3Space>): KeepClearRect[] {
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
  log: line => appendLog(supportDir, 'companion', line),
}) : null;
let motionSources = new Set<string>();
const collaborationPids = () => [process.pid, helper?.pid, renderer?.pid].filter((pid): pid is number => pid !== undefined);
const avatarExcluded = () => rendererExcludesCapture() && readObject(configPath).hide_on_screen_capture !== false;
protectOverlays(avatarExcluded);
const frames: FrameHub | null = helper && sharedBlacklist && new FrameHub({
  reader: helperDisplays ?? media, displays: helperDisplays ? () => helperDisplays.displays() : displays, screens: displays, cursorScreen, helper,
  blacklist: () => sharedBlacklist.rules(),
  drawing: () => annotationOverlay?.drawingWindow ?? null,
  panelBounds: () => collaboration?.bounds() ?? null,
  avatar: () => {
    const pid = renderer?.pid, windowId = hostLink?.avatarWindowNumber;
    if (!pid || !windowId) return null;
    const s = placer?.anchorSample(), visual = c3Rect(s?.visual ?? s?.body ?? null), body = hostLink?.avatarBodyBox;
    const box = visual ?? (body && { x: body.x, y: body.y, width: body.w, height: body.h });
    if (!box) return null;
    const y = helperYFor()(box.y, box.height, screen.getPrimaryDisplay().bounds.height);
    return { pid, windowId, bounds: { ...box, y } };
  },
  uncaptured: ids => helperDisplays ? helperDisplays.uncaptured(ids) : avatarExcluded() ? ids.filter(id => id === hostLink?.avatarWindowNumber) : [],
  avatarExcluded,
  ownPids: collaborationPids,
  paused: () => !attention?.reading || hostLink?.hidden === true, front: () => attention?.lastSample ?? null,
  panelFocused: () => collaboration?.holdingFocus() ?? false,
});
/** No sharing before explicit start. The ambient sampler contributes only safety and focus information. */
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
  allowText: () => allowsOCR(contextPolicy(readObject(configPath))),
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
  log: (line) => appendLog(config!.supportDir, 'companion', line),
}) : null;
/** 按住 Option 把她拖到窗口上 (handover/window.ts); none with `--no-attention`. */
const windowHandover = config && helper ? shellWindowHandover({ argv: process.argv, helper, settings: () => readObject(configPath),
  helperY: helperYFor(), mainHeight: () => screen.getPrimaryDisplay().bounds.height, desktop: () => desktop }) : null;
/** The computer control host over the helper (src/main/control/shell.ts), for agentd's desktop tools, whatever the plug-ins:
 *  it refuses reading while screen_reading and computer_use are off in config.json and acting while computer_use is off; none
 *  with `--no-attention` unless `--control` is given. */
const control = config && helper && sharedBlacklist ? shellControl({
  argv: process.argv, helper, blacklist: sharedBlacklist, supportDir: config.supportDir, configPath,
  saved: (path) => loadConfig(path),
  sharedCrop: target => frames?.control(target) ?? Promise.resolve(null),
  ownPids: collaborationPids,
  panelFocused: () => collaboration?.holdingFocus() ?? false,
  log: (line) => appendLog(config!.supportDir, 'companion', line),
  onState: (state) => {
    desktop?.source.setComputerUse(state);
    desktop?.pushState();
  },
}) : null;
if (control) store?.subscribe((e) => control.feed(e));
/** A placement space rect in C3 global points. */
function c3Rect(r: Rect | null): HelperRect | null {
  if (r === null) return null;
  const c = (cursorSpace ??= c3Space(screen)).rectToC3(r);
  return { x: c.x, y: c.y, width: c.w, height: c.h };
}
/** agentd's pause, meeting and quiet, for `desktop.onState`; each change goes to the menu bar icon and the pages watching it. */
const observation = agentdClient === null ? null : (() => {
  const client = agentdClient;
  return new ObservationControl({
    request: client.json.bind(client),
    now: Date.now,
    paused: () => attention?.pauseIntake(),
    changed: () => {
      menus.refreshIcon();
      desktop?.pushState();
    },
    after: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  });
})();
store?.subscribe((e) => observation?.receive(e));
/** agentd's observation state read again. */
function refreshObservation(): void {
  void observation?.load();
}
const diagStream = runtimePath === null ? null : new FeedClient(runtimePath, '/diag/stream',
  (line) => appendLog(config!.supportDir, 'companion', `DIAG ${line}`));
const diagSource = diagStream && new SharedSource((emit) => diagStream.start((e) => emit({ event: e.event, id: e.id ?? null, data: e.data })),
  () => diagStream.stop());

/** The surface, document state and, for a desktop panel, its own ops of each web contents that has the bridge, by id. */
const pages = new Map<number, { surface: Surface; page: PageSession; ops?: ReadonlyMap<string, Handler<PageSession>> }>();
const pageContents = new WeakMap<PageSession, WebContents>();
/** The desktop panels (desktop/assembly.ts); made once the app is ready with the web UI built. */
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
/** The main window's ops context, whose PlaylistHost the menus share. */
let mainCtx: OpsContext | null = null;
/** 屏幕识读, 显示 / 隐藏角色 and 读取选中文字; registered once the app is ready and re-synced when `plan()` changes. */
let hotkeys: ShellHotkeys | null = null;
let hotkeysInitialized = false;
let hotkeysReading: boolean | null = null;
/** `settings.onChange`: config.json keys something other than a settings page changed. */
const settingsChanges = new SettingsChanges();
settingsChanges.subscribe(() => {
  attention?.refresh();
  // The desktop panels' rows (状态图标, 对话气泡 and others) take effect now, not at the next presence poll.
  desktop?.pushState();
  protectOverlays(avatarExcluded);
});
/** 录热键 for the settings page, from the main window's key events. */
const hotkeyRecorder = new HotkeyRecorder({ helper, platform: shellPlatform(), pause: (on) => pushToTalk?.pause(on) });
/** Her visibility reason and the hide that expires after 30 minutes. */
const visibility = new AvatarVisibility({
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  expired: () => { setAvatarHidden(false, 'hide_expired'); },
});
/** The pages' navigation, edit menu and error log guards. */
const webGuard: WebGuardPorts = {
  origin: ORIGIN,
  openExternal: (url) => { void shell.openExternal(url); },
  popUpMenu: (contents, items) => Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(contents) ?? undefined }),
  uiLog: logPath(config?.supportDir ?? supportDir, 'ui'),
  ...(DEV_WEB !== null && { devLog: (line: string) => log(line) }),
  recordError: (e) => recordError(config?.supportDir ?? supportDir, e),
};
/** Saves rows by web id as the settings page does, with the save's live effects. */
const saveRows = async (changes: Record<string, unknown>) =>
  (await ops.get('settings.save')!([changes], new PageSession(() => {}))) as { error?: string };
/** Clicks on her and the desktop actions that act on her (interaction/shell.ts). */
const interaction = config && agentdClient !== null ? (() => {
  const client = agentdClient;
  return interactionShell({
    request: client.text.bind(client),
    settings: () => readObject(configPath), link: hostLink, desktop: () => desktop,
    saveSettings: saveRows,
    openSessions: () => openMainAt(sessionsRoute()),
    // The wheel opens with its centre at the click.
    onContextMenu: (at, held) => {
      const p = (cursorSpace ??= c3Space(screen)).rectFromC3({ x: at.x, y: at.y, w: 0, h: 0 });
      if (desktop) desktop.openWheel({ x: p.x, y: p.y }, held);
      else appendLog(config!.supportDir, 'companion', 'wheel: no desktop panels to open it in');
    },
    onRingPointer: (phase, at) => {
      const p = (cursorSpace ??= c3Space(screen)).rectFromC3({ x: at.x, y: at.y, w: 0, h: 0 });
      desktop?.ringPointer(phase, { x: p.x, y: p.y });
    },
    clickThroughChanged: () => {
      runtimeChanged();
      desktop?.pushState();
    },
    log: (line) => appendLog(config!.supportDir, 'companion', line),
  });
})() : null;

const log = (line: string) => appendLog(supportDir, 'web-main', line);

/** A sandboxed page without the bridge: why the packaged launch failed, else that the web UI has not been built. */
function webMissingPage(): string {
  const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  const { title, text } = webMissing({ bootstrapError, packaged: CONTENTS !== null, webDist: WEB_DIST });
  const body = `<h2>${title}</h2>
<p>${escape(text)}</p>${bootstrapError === null ? `\n<p>${i18n.t('appMain:missing.stillRunning')}</p>` : ''}`;
  const html = `<!doctype html><meta charset="utf-8"><title>Agentic Complex</title>
<body style="font: 15px system-ui; margin: 48px; color: #222">
${body}</body>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

const glassOnSystem = glassSupported(shellPlatform(), release());
/** The 外观 rows as config.json holds them; no glass while the system reduces transparency. */
const appearanceNow = () => appearanceOf(settingsNow(),
  glassOnSystem && !nativeTheme.prefersReducedTransparency);
/** The first-run guide's window while it is open. */
let guideWindow: BrowserWindow | null = null;
/** The guide's ground and page; its zoom stays 1, its window being sized for the page at 1. */
const applyGuideAppearance = () => applyAppearance({ ...appearanceNow(), zoom: 1 }, shellPlatform(),
  { theme: nativeTheme, window: guideWindow && !guideWindow.isDestroyed() ? guideWindow : null });
/** The theme for every window, the main window's ground, page and zoom, and the guide's. */
const applyAppearanceNow = () => {
  applyAppearance(appearanceNow(), shellPlatform(), { theme: nativeTheme, window: mainWindow });
  applyGuideAppearance();
};
/** A saved 界面语言: the menus, then every page (its preload sets `<html lang>`, which the page's i18n follows). The tray menu
 *  is built at each open. */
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
    // A glass ground while 外观 › 窗口背景 says 磨砂; the page then lays its own ground over it only in part.
    ...mainWindowGround(shellPlatform(), appearanceNow().glass),
    webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: true },
  });
  const contents = win.webContents, id = contents.id;
  insertPageChrome(contents);
  // Each document gets the 外观 rows again (its root attributes), and the window its zoom.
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
  reloadOnceGone(win, serve ? `${ORIGIN}/main.html` : webMissingPage(), (line) => appendLog(supportDir, 'companion', `main window ${line}`));
  win.on('unresponsive', () => appendLog(supportDir, 'companion', 'main window page unresponsive'));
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

// A test instance (another support dir) must not take the focus from the user's app.
const mainOpener = mainWindowOpener(() => mainWindow, makeMainWindow, supportDir === DEFAULT_SUPPORT_DIR);

function trayIcon(icon: IconBitmap): NativeImage {
  const b = themedTrayIcon() ? squareIcon(icon, nativeTheme.shouldUseDarkColorsForSystemIntegratedUI) : icon;
  return trayImage(nativeImage.createFromBitmap(Buffer.from(b.pixels), { width: b.width, height: b.height, scaleFactor: 2 }));
}

/** Asks on the main window; true to go on. */
async function confirm(text: string, signal?: AbortSignal): Promise<boolean> {
  // An abort answers as the cancel button.
  const options = { type: 'question' as const, message: text, buttons: [i18n.t('appMain:dialog.cancel'), i18n.t('appMain:dialog.ok')], defaultId: 1, cancelId: 0, signal };
  // A sheet on a hidden main window never shows.
  const { response } = mainWindow?.isVisible() ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
  return response === 1;
}

/** workspace.py READ_SUFFIXES: agentd reads no other type. */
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
  const savedRender = {
    /** The link reads the switches from config.json again. */
    touch: () => { hostLink?.touchSettingsChanged(); },
    /** `keys`: the changed live render settings. */
    renderLive: (keys: string[]) => sendLiveRender(hostLink, readObject(configPath), keys, () => { void renderer?.restart(); },
      (line) => appendLog(config?.supportDir ?? supportDir, 'companion', line)),
  };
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
    // Only the main window's messages are marked.
    turnMarks: surface === 'main' ? turnMarks : null,
    dockOpen: () => desktop?.holdsWalks ?? false, reducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
    library: config && {
      catalog: config.characterCatalog, launched,
      characterName: config.characters.find((c) => c.id === config!.character)?.name ?? '',
      hookCommand: hookCommand(config.python, config.agentdDir, config.supportDir,
        { port: config.agentdPort, stateDir: config.agentdStateDir }, shellPlatform(), PYTHON_FLAGS),
      runTool: (script, args, progress, signal) => runAgentdTool(config!.python, PYTHON_FLAGS, config!.agentdDir, script, args, progress, signal),
      recoverRole,
      unloadable: (id, pkg) => unloadable?.of(id, pkg) ?? null,
      // The renderer's supervisor, agentd's and the switch read `config.characters` and `config.character`; an import adds to them.
      rosterChanged: () => {
        serve?.invalidateCharacters();
        try {
          const fresh = loadConfig(configPath);
          // An empty library's character is '' until one is installed.
          config!.characters = fresh.characters;
          config!.character = fresh.character;
          config!.damagedCharacters = fresh.damagedCharacters;
        } catch (e) {
          appendLog(config!.supportDir, 'companion', `roster not refreshed: ${errorText(e)}`);
        }
      },
    },
    confirm,
    gestured: (page) => desktop?.gestured(page) ?? false,
    shell: {
      openExternal: (url) => shell.openExternal(url), openPath: (path) => shell.openPath(path),
      showItemInFolder: (path) => shell.showItemInFolder(path),
    },
    clipboard: { writeText: (text) => clipboard.writeText(text) },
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
      build: bundleBuild(CONTENTS, (line) => appendLog(supportDir, 'companion', line), shellPlatform()), updateChannel: PACKED_UPDATE_CHANNEL },
    loginItem: {
      // Only the installed app's instance owns the system login item.
      enabled: () => openAtLogin(app, config?.supportDir === DEFAULT_SUPPORT_DIR, windowsLauncher, explicitConfig),
      set: (on) => app.setLoginItemSettings(windowsLauncher ? { path: windowsLauncher, openAtLogin: on } : { openAtLogin: on }),
    },
    desktopShortcut: windowsLauncher && !explicitConfig ? (on) => windowsDesktopShortcut(windowsLauncher, (line) => appendLog(supportDir, 'companion', line), on) : undefined,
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
      ...savedRender,
    },
    settingsChanges, settingsChanged: (keys) => {
      settingsKeysChanged(keys);
      // With the setting off the close-up polls nothing, so turning it on must start it.
      if (keys.includes('render_camera_auto_closeup')) camera?.closeup.refresh();
    },
    openOnboarding: () => guide.begin(),
    quit: () => app.quit(),
    adjustCamera: camera ? () => camera.camera.begin() : null,
    checkUpdates,
    endOnboarding: (destination) => guide.end(destination),
    openQuickInput: config && (() => { desktop?.openQuickInput(); }),
    greet: config && hostLink && agentdClient !== null ? guideGreeting(hostLink, agentdClient, config.supportDir) : null,
    openMain: openMainAt,
    unregisteredHotkeys: () => unregisteredHotkeys(hotkeys, desktop?.quickInputFailed ?? null, pushToTalk?.failedHotkey ?? null),
    hotkeyRefusalCodes: (): Record<string, string> => (pushToTalk?.failedCode ? { voice_hotkey: pushToTalk.failedCode } : {}),
    // Main and onboarding windows both record through the calling web contents.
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

/** The pages' server; made again at each dev deployment of the web, since it resolves `current` to the deployment's directory. */
function makeServe(): UiServe | null {
  try {
    // A packaged app serves its web-ui component's pages, whose art is inside them.
    const packagedPages = bootstrapError === null ? webRoot(RESOURCES, packaged) : null;
    const { root, art } = pagesRoot({ devWeb: DEV_WEB, webSrc: WEB_SRC, packaged: packagedPages, webDist: CONTENTS === null ? WEB_DIST : null,
      uiArt: UI_ART, devResources: config?.devResources ?? null });
    if (root === null) {
      log(`no web UI: ${bootstrapError !== null ? 'the packaged launch failed' : 'the app has no web-ui component'}; showing the error page`);
      return null;
    }
    const catalog = config?.characterCatalog ?? null;
    // Packaged pages hold their game UI art; a repo launch serves its source.
    const gameUi = packagedPages === null ? GAME_UI : null;
    return uiServer(root, art, catalog === null ? null
      : { bytes: (id, kind) => characterArt(catalog, id, kind), image: (bytes) => nativeImage.createFromBuffer(bytes) }, gameUi,
      lookThumbs ? (id, look) => lookThumbs.bytes(id, look) : null);
  } catch (e) {
    log(`no web UI (${errorText(e)}); showing the error page`);
    return null;
  }
}

/** The guide's end has her greet over the C3 link, its clip from agentd, and her opening line from agentd. */
function guideGreeting(link: HostLink, client: AgentdClient, dir: string): (destination: OnboardingDestination | null) => void {
  const note = (line: string) => appendLog(dir, 'companion', line);
  return (destination) => void greetOnDesktop({
    character: () => link.currentCharacter,
    agentd: client,
    playChain: (character, start) => playToEnd(link, randomUUID(), character, start, note),
    log: note,
  }, destination).catch((e: unknown) => note(`ONBOARDING greeting failed: ${errorText(e)}`));
}

/** `desktop.onState` for a page outside the desktop panels: the guide's last step and the main window, which reads agentd's
 *  observation state again when it changes. */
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
/** The first-run guide's window (onboarding/window.ts). */
const guide = onboardingWindow({
  configPath,
  // The main window's ground; its page lays its own over the glass only in part.
  makeWindow: (options) => {
    const win = new BrowserWindow({ ...options, ...mainWindowGround(shellPlatform(), appearanceNow().glass),
      webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false } });
    guideWindow = win;
    win.on('closed', () => { if (guideWindow === win) guideWindow = null; });
    win.webContents.on('dom-ready', () => applyGuideAppearance());
    reloadOnceGone(win, `${ORIGIN}/main.html#/onboarding`, (line) => appendLog(supportDir, 'companion', `guide window ${line}`));
    return win;
  },
  served: () => serve !== null,
  workArea: () => screen.getPrimaryDisplay().workAreaSize,
  // 在桌面上 on the last step reads the desktop panels' state.
  ops: () => (config ? guideOpen() : null),
  register: (contents, page, guideOps) => pages.set(contents.id, { surface: 'onboarding', page, ops: guideOps }),
  unregister: (id) => pages.delete(id),
  openMain: openMainAt,
  // A test instance (another support dir) must not take the focus from the user's app.
  activate: supportDir === DEFAULT_SUPPORT_DIR,
  guard: webGuard,
  log,
});

/** `desktop.onState` as far as this shell knows it. */
function desktopState(): Record<string, unknown> {
  const s = readObject(configPath);
  const id = blockedStartup === null ? currentCharacterOf(switcher, hostLink, launched) : null;
  const name = (c: string) => config?.characters.find((x) => x.id === c)?.name ?? c;
  return {
    hidden: hostLink?.hidden ?? false, clickThroughAll: hostLink?.clickThroughAll ?? false, freeRoam: !stayInPlace(s),
    framing: s.framing === 'bust' ? 'bust' : 'full',
    quietUntil: observation?.quietUntil() ?? null, meeting: observation?.meeting() ?? false, pausedUntil: observation?.pausedUntil() ?? null,
    hiddenUntil: hostLink?.hidden ? visibility.hiddenUntil : null,
    showPresence: s.desktop_presence !== false, showHoverHints: s.desktop_hover_hints !== false, ...desktopBubble(s, shellPlatform()),
    character: id && { id, name: name(id) }, characters: (config?.characters ?? []).map((c) => ({ id: c.id, name: c.name })),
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

/** The processes and her visibility as this shell reads them; the character comes from the switch's `onChange`, agentd's stage and degraded from `onHealth`. This shell
 *  has no visibility reason or click-through-all. */
function runtimeChanged(): void {
  runtime.send({ kind: 'child', name: 'agentd', state: agentdState, pid: supervisor?.pid ?? null });
  runtime.send({ kind: 'child', name: 'avatar', state: rendererState, pid: renderer?.pid ?? null });
  for (const service of services?.values() ?? []) runtime.send({ kind: 'service', id: service.id, view: service.view });
  runtime.send({ kind: 'visibility', view: { hidden: hostLink?.hidden ?? false, reason: visibility.reason,
    fullscreenHidden: watchers?.fullscreenHidden ?? false, clickThroughAll: hostLink?.clickThroughAll ?? false } });
  menus.refreshIcon();
  // The desktop state goes out with the icon.
  desktop?.pushState();
}

/** Every way of showing or hiding her comes here. */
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

/** Opens the main window at hash route `route` (a desktop panel's `window.openMain`). */
function openMainAt(route: string, activate = true): void {
  // The agent's entry leaves a focused main window on its page.
  if (!activate && mainWindow?.isFocused()) return;
  mainOpener.open(activate);
  if (mainWindow) pages.get(mainWindow.webContents.id)?.page.pushRoute(route.replace(/^#/, ''));
}

/** A click shows the file. */
function notifyCaptureSaved(file: string): void {
  const saved = new Notification({ title: i18n.t('appMain:capture.saved'), body: file });
  saved.on('click', () => shell.showItemInFolder(join(CAPTURE_DIR, file)));
  saved.show();
}

/** The menus' state and ports, read when a menu opens, and the menu bar icon, the Mac's only (menus/shell.ts). */
/** agentd's inbox for the tray menu's 最近消息 and the status chip's 未读. */
const inbox = new Inbox(agentdClient, (line) => log(line));
inbox.onChange = () => desktop?.inboxChanged();
// agentd keeps 最近消息 and 未读 over its own restarts and drops them at a new launch of the shell.
process.env.AGENTD_SHELL_LAUNCH = randomUUID();
const menus = shellMenus({
  recent: inbox,
  characters: () => config && config.characters.map((c) => ({ id: c.id, name: c.name })),
  currentCharacter: () => blockedStartup === null ? currentCharacterOf(switcher, hostLink, launched) : null,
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
/** Persists `'beta'` when a beta build has no saved `update_channel`, so installing a stable release mirrored to the beta
 *  feed does not silently flip the user back to `'stable'`. */
const preserveBetaChannel = (channel: UpdateChannel): void => {
  if (channel !== 'beta' || readObject(configPath).update_channel !== undefined) return;
  try {
    saveSettings(configPath, { update_channel: 'beta' });
  } catch (e) {
    appendLog(config?.supportDir ?? supportDir, 'companion', `update_channel not saved: ${errorText(e)}`);
  }
};
if (updatesOn && config !== null) preserveBetaChannel(PACKED_UPDATE_CHANNEL);
const updater = new Updater({
  enabled: updatesOn,
  auto: () => readObject(configPath).auto_update_check !== false,
  packed: PACKED_CHANNEL,
  channel: () => settingsNow(PACKED_UPDATE_CHANNEL).update_channel as UpdateChannel,
  manager: (prerelease, options) => githubManager(AAC_UPDATE_REPO!, prerelease, options),
  preserveChannel: preserveBetaChannel,
  ask: async (message, detail, buttons) =>
    (await dialog.showMessageBox({ type: 'info', message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true })).response,
  quit: () => app.quit(),
  log: (line) => appendLog(config?.supportDir ?? supportDir, 'companion', line),
});
/** 检查更新 of the menus; greyed where nothing is checked. */
const checkUpdates = updatesOn ? () => { void updater.check(true); } : undefined;

/** With the web panels: the loading card, under the character's name and the
 *  stage's title. */
function showAvatarLoading(loading: Loading): void {
  const name = (id: string) => config?.characters.find((c) => c.id === id)?.name ?? id;
  desktop?.source.setAvatarLoading(loading.kind === 'loading'
    ? { kind: 'loading', character: name(loading.character), title: AVATAR_STAGE_TITLES[loading.stage] ?? loading.stage }
    : loading.kind === 'recovering' ? { ...loading, character: name(loading.character) } : loading);
}

/** config.json `desktop_hover_hints`, read at most once a second. */
const hoverHints = { on: true, at: -Infinity };

function startDesktop(): void {
  if (!config || !serve || agentdClient === null) return;
  const client = agentdClient;
  const toDip = c3Dip(screen), space = c3Space(screen), screens = displayCache(space, screen);
  const panelWindows: GroupPorts = {
    options: () => ({ ...overlayOptions(), width: 100, height: 100,
      webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false } }),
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
    toDip, screens,
    cursorDip: () => screen.getCursorScreenPoint(),
    mouse: () => {
      const p = screen.getCursorScreenPoint();
      const r = space.fromDip({ x: p.x, y: p.y, width: 0, height: 0 });
      return { x: r.x, y: r.y };
    },
    clickThroughAll: () => hostLink?.clickThroughAll ?? false,
    register: (contents, page, panelOps) => pages.set(contents.id, { surface: 'stack', page, ops: panelOps }),
    unregister: (id) => pages.delete(id),
    baseOps: surfaceOps('stack'),
    request: client.text.bind(client),
    lookTarget: async () => {
      if (!context) throw new BridgeFailure('offline', i18n.t('appMain:app.lookUnavailable'));
      return context.lookTarget();
    },
    ...(turnMarks && { marks: turnMarks }),
    feed: feedSource,
    mouseDowns: (listener) => watchers?.onMouseDown(listener) ?? (() => {}),
    notifier: new SystemNotifier({ supported: () => Notification.isSupported(), create: (c) => new Notification(c),
      notificationPath: (id) => desktop?.source.notificationPath(id) ?? null, openMain: openMainAt, recent: inbox,
      granted: async () => (await helperStatus({ helper, log }))?.notifications === 'granted' }),
    sample: () => placer?.anchorSample() ?? { now: performance.now() / 1000, body: null, bodyAt: null, visual: null, placement: null, dragging: false },
    avatarHidden: () => hostLink?.hidden ?? false,
    frontFullscreen: () => watchers?.frontFullscreen ?? false,
    covers: () => (hostLink?.coveredBy ?? []).map((b) => space.rectFromC3(b)),
    reserved: () => collaborationAreas(space).map(area => area.frame),
    bust: () => {
      const c = (hostLink?.lastPipeline?.render as { camera?: { framing?: unknown; face?: unknown } } | undefined)?.camera;
      const face = c?.face;
      return c?.framing === 'bust' && Array.isArray(face) && face.length === 2 && face.every((x) => typeof x === 'number')
        ? { face: face as [number, number] } : null;
    },
    figure: () => (hostLink ? `${hostLink.currentCharacter ?? ''}/${hostLink.currentAppearance ?? ''}` : null),
    hover: () => {
      const p = screen.getCursorScreenPoint();
      const at = space.fromDip({ x: p.x, y: p.y, width: 0, height: 0 });
      const hidden = hostLink?.hidden ?? false;
      const near = (grow: number) => avatarHovered({
        ...(placer?.hoverSample({ x: at.x, y: at.y }, grow) ?? { hit: false, age: null, dragging: false }), hidden,
        clickThroughAll: hostLink?.clickThroughAll ?? false, switching: hostLink?.characterSwitching ?? false,
        buttonsDown: watchers?.buttonsDown ?? false, lastCursorHit: hostLink?.lastCursorHit ?? false });
      return {
        present: !!hostLink?.connected && !hidden && placer?.anchorSample().body != null,
        get hovered() { return near(0); },
        within: near,
        hints: (() => {
          const now = performance.now();
          if (now - hoverHints.at >= 1000) Object.assign(hoverHints, { on: peekObject(configPath).desktop_hover_hints !== false, at: now });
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
        if (readObject(configPath).framing === 'bust') void saveRows({ 'rnd.bustRise': 0 }).then((r) => { if (r.error) log(`bust rise not reset: ${r.error}`); });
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
    ringOpened: refreshObservation,
    systemPaused: () => attention?.systemPaused ?? false,
    log: (line) => appendLog(config!.supportDir, 'companion', line),
  });
  drops?.desktopReady();
  desktop.start();
  desktop.source.onCount = (n) => menus.pendingApprovalsChanged(n);
  desktop.source.onVoiceDownload = () => void pushToTalk?.download();
  if (agentdState.kind === 'running') desktop.agentd(true);
  // The renderer starts before the panels.
  if (renderer) showAvatarLoading(renderer.loading);
}

ipcMain.on(BRIDGE_BOOT, (e) => {
  const entry = pages.get(e.sender.id);
  const helperOps = helper?.hello?.ops;
  e.returnValue = entry ? boot(entry.surface, shellPlatform(), Array.isArray(helperOps) ? helperOps as string[] : null,
    hostLink ? (hostLink.connected ? hostLink.capabilities : null) : [], hostLink != null, i18n.language as UiLanguage,
    !!windowsLauncher && !explicitConfig) : null;
});

// Dropped and pasted files, from the preload only (src/main/ops/adopt.ts); the main frame's page gets handles back.
ipcMain.handle(FILES_ADOPT, (e, paths: unknown) => {
  const page = filePage(e, pages.get(e.sender.id));
  return page ? adoptPaths(paths, page.picked) : [];
});
ipcMain.handle(FILES_RELEASE, (e, handle: unknown) => {
  if (typeof handle === 'string') filePage(e, pages.get(e.sender.id))?.release(handle);
});
ipcMain.handle(FILES_PASTE, (e, items: unknown) => {
  const page = filePage(e, pages.get(e.sender.id));
  return page && config ? adoptPasted(items, page, join(config.supportDir, 'pasted')) : [];
});

ipcMain.handle(BRIDGE_INVOKE, (e, message: unknown): Reply | Promise<Reply> => {
  const entry = pages.get(e.sender.id), frame = e.senderFrame;
  if (!entry || !frame) return { ok: false, error: { code: 'forbidden_frame', detail: 'no bridge surface' } };
  const win = BrowserWindow.fromWebContents(e.sender);
  if (win) pageContents.set(entry.page, win.webContents);
  const reply = handle(entry.surface, { mainFrame: frame === e.sender.mainFrame, origin: frame.origin }, message, entry.ops ?? ops, entry.page,
    (op, code) => recordError(config?.supportDir ?? supportDir, { component: 'bridge', code: 'op_failed', message: `${op} ${code}`, req: op }));
  // A live preview's failure is recorded with its code and detail.
  void Promise.resolve(reply).then((r) => {
    const record = previewFailureRecord((message as { op?: unknown } | null)?.op, r, currentCharacterOf(switcher, hostLink, launched));
    if (record !== null) recordError(config?.supportDir ?? supportDir, record);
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

/** Registers global hotkeys, or re-registers them when `plan().has('reading')` changes after an agentd restart. */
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
    settings: () => readObject(configPath), context: reading ? context : null,
    avatarHidden: () => hostLink?.hidden ?? false, setHidden: (hidden, reason) => { setAvatarHidden(hidden, reason); },
    quickInput: () => desktop && ((first) => desktop!.openQuickInput(first)),
    clickThroughAll: hostLink && { on: () => hostLink.clickThroughAll, set: (on) => {
      hostLink.clickThroughAll = on;
      runtimeChanged();
      desktop?.pushState();
    } },
    commandRing: () => desktop,
    talk: () => (pushToTalk ? pushToTalk.tap() : appendLog(config!.supportDir, 'companion', 'VOICE tap no_push_to_talk')),
    log: (line) => appendLog(config!.supportDir, 'companion', line),
  });
  hotkeys?.talk(agentdState.kind === 'running' && plan().has('pushToTalk') && pushToTalk !== null);
}

let childrenStopped = false;
/** The first `will-quit` stops the children; a later one waits for that. */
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
      appendLog(supportDir, 'companion', `quit: ${what} stop failed: ${errorText(err)}`);
    }
  };
  flushErrors();
  updater.stop();
  store?.stop();
  forwarding?.stop();
  diagStream?.stop();
  desktop?.stop();
  hotkeys?.stop();
  hotkeyRecorder.cancel();
  camera?.stop();
  weather?.stop();
  cameraOverlay?.stop();
  resizeOverlay?.stop();
  photoOverlay?.stop();
  annotationOverlay?.stop();
  cardsOverlay?.stop();
  grantGuide?.stop();
  titleOverlay?.stop();
  placer?.stop();
  sharedBlacklist?.stop();
  watchers?.stop();
  recorders?.stop();
  context?.stop();
  live?.agentd(false);
  endMocapLive();
  media.dispose();
  // Its act at hand ends now; the helper stops after it.
  const controlStopped = stop('computer control', () => control?.stop());
  looks?.stop();
  devReloader?.stop();
  stopCharacterTools();
  const dropMmd = () => stop('mmd scans', async () => {
    if (config) dropMmdScans(mmdScanRoot(config.supportDir));
  });
  // After the renderer and agentd: Windows refuses to delete a clip the renderer still has open.
  const dropClips = () => stop('generated clips', async () => {
    if (config) rmSync(generatedClipDir(config.supportDir), { recursive: true, force: true });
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
  const pastedRoot = config?.supportDir ?? supportDir;
  dropOldPasted(pastedRoot);
  setInterval(() => dropOldPasted(pastedRoot), 3600_000);
  // Left by a crash or a quit that could not delete them.
  try {
    if (config) dropMmdScans(mmdScanRoot(config.supportDir));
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
    hostLink?.setSuspended(true);
    attention?.setSystemSleep(true);
  });
  powerMonitor.on('resume', () => {
    hostLink?.setSuspended(false);
    attention?.setSystemSleep(false);
    // An end of quiet or the pause may have passed while the timers slept.
    refreshObservation();
  });
  setAppMenu();
  runtimeChanged();
  for (const service of services?.values() ?? []) service.start();
  supervisor?.start();
  helper?.start();
  if (config && hostLink) {
    const space = c3Space(screen, screenKeys ?? undefined);
    // The placer asks every tick; config.json is read at most four times a second.
    const stay = { on: false, at: -Infinity };
    const p = placer = new AvatarPlacer({
      link: hostLink, supportDir: config.supportDir, space,
      stayInPlace: () => {
        const now = Date.now();
        if (now - stay.at >= 250) Object.assign(stay, { on: stayInPlace(peekObject(configPath)), at: now });
        return stay.on;
      },
      keyIdle: readKeyIdle,
      // Electron has no occlusion state: a covered main window still counts as shown.
      mainWindow: () => (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()
        ? space.fromDip(mainWindow.getBounds()) : null),
      keepClearSources: () => [...collaborationAreas(space), ...watchers?.keepClear((r) => space.rectFromC3(r)) ?? []],
      unitAt,
      log: (line) => appendLog(config!.supportDir, 'hostlink', `HOSTLINK ${line}`),
    });
    p.start();
    resizeOverlay = new ResizeOverlayWindow({
      url: `${ORIGIN}/stack.html#/resize`,
      makeWindow: () => {
        const win = new BrowserWindow({ ...overlayOptions(), width: 100, height: 100,
          webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false } });
        makeOverlay(win, 'resize', macAddon);
        guardWebContents(win.webContents, 'stack', webGuard);
        return win;
      },
      toDip: (r) => c3Dip(screen)(r), fromC3: (b) => space.rectFromC3(b), cursor: () => screen.getCursorScreenPoint(),
      presses: (listener) => watchers?.onMouseDown(listener) ?? (() => {}),
      register: (contents, page, panelOps) => pages.set(contents.id, { surface: 'stack', page, ops: panelOps }),
      unregister: (id) => pages.delete(id),
      get baseOps() { return overlayOps('resize'); },
      target: p,
    });
    photoOverlay = new PhotoOverlayWindow({
      url: `${ORIGIN}/stack.html#/photo`,
      makeWindow: () => {
        const win = new BrowserWindow({ ...overlayOptions(), width: 100, height: 100,
          webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false } });
        // On 调整镜头's level.
        makeOverlay(win, 'camera', macAddon);
        guardWebContents(win.webContents, 'stack', webGuard);
        return win;
      },
      toDip: (r) => c3Dip(screen)(r), fromC3: (b) => space.rectFromC3(b), screens: () => space.screens(),
      cursor: () => screen.getCursorScreenPoint(),
      presses: (listener) => watchers?.onMouseDown(listener) ?? (() => {}),
      register: (contents, page, panelOps) => pages.set(contents.id, { surface: 'stack', page, ops: panelOps }),
      unregister: (id) => pages.delete(id),
      get baseOps() { return overlayOps('photo'); },
      // As 调整镜头's: her visual rect, else her body's, else her hit capsules' box; none without them.
      figure: () => {
        const s = p.anchorSample(), r = c3Rect(s.visual ?? s.body ?? null);
        return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : hostLink.avatarBodyBox;
      },
      link: linkAvatarHost(hostLink, (hidden) => setAvatarHidden(hidden), { captureDir: CAPTURE_DIR, captureSaved: notifyCaptureSaved }),
      copyCapture: async (file) => {
        let png: Buffer;
        try {
          png = readFileSync(join(CAPTURE_DIR, file));
        } catch {
          return false;
        }
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })]);
        return true;
      },
      revealCapture: (file) => shell.showItemInFolder(join(CAPTURE_DIR, file)),
    });
    // A press outside the close buttons belongs to the app under them; one inside a box is also told to agentd.
    annotationOverlay = new AnnotationOverlayWindow({
      mayPlace: w => live?.mayPlace(w.id, w.pid, { x: w.bounds.x, y: w.bounds.y, width: w.bounds.w, height: w.bounds.h }) ?? true,
      matchPage: (list, previous) => matchPage(list, previous, live?.pageSurface() ?? null, nativeImage, at => live?.takeLayout(at)),
      url: `${ORIGIN}/stack.html#/annotate`,
      makeWindow: () => {
        const win = new BrowserWindow({ ...overlayOptions(), width: 100, height: 100,
          webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false } });
        makeOverlay(win, 'annotate', macAddon);
        win.setContentProtection(true);
        guardWebContents(win.webContents, 'stack', webGuard);
        return win;
      },
      toDip: (r) => c3Dip(screen)(r), fromC3: (b) => space.rectFromC3(b), screens: () => space.screens(),
      cursor: () => screen.getCursorScreenPoint(),
      register: (contents, page, panelOps) => pages.set(contents.id, { surface: 'stack', page, ops: panelOps }),
      unregister: (id) => pages.delete(id),
      get baseOps() { return overlayOps('annotate'); },
      figure: () => {
        const s = p.anchorSample(), r = c3Rect(s.visual ?? s.body ?? null);
        return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : hostLink.avatarBodyBox;
      },
      helper, helperY: helperYFor(), mainHeight: () => screen.getPrimaryDisplay().bounds.height,
      onGone: (id, reason) => {
        const client = agentdClient;
        if (client === null) return;
        void postAnnotation('/annotations/gone', { id, reason }, `gone id=${id} reason=${reason}`, (path, body) => client.request('POST', path, body),
          (line) => appendLog(config!.supportDir, 'companion', line));
      },
      mouseDowns: (listener) => watchers?.onMouseDown(listener) ?? (() => {}),
      onPressed: (id) => {
        const client = agentdClient;
        if (client === null) return;
        void postAnnotation('/annotations/pressed', { id }, `pressed id=${id}`, (path, body) => client.request('POST', path, body),
          (line) => appendLog(config!.supportDir, 'companion', line));
      },
    });
    cardsOverlay = new CardsOverlayWindow({
      url: `${ORIGIN}/stack.html#/cards`,
      makeWindow: () => {
        const win = new BrowserWindow({ ...overlayOptions(), width: 100, height: 100,
          webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false } });
        makeOverlay(win, 'cards', macAddon);
        guardWebContents(win.webContents, 'stack', webGuard);
        return win;
      },
      toDip: (r) => c3Dip(screen)(r), fromC3: (b) => space.rectFromC3(b), screens: () => space.screens(),
      cursor: () => screen.getCursorScreenPoint(),
      register: (contents, page, panelOps) => pages.set(contents.id, { surface: 'stack', page, ops: panelOps }),
      unregister: (id) => pages.delete(id),
      get baseOps() { return overlayOps('cards'); },
      figure: () => {
        const s = p.anchorSample(), r = c3Rect(s.visual ?? s.body ?? null);
        return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : hostLink.avatarBodyBox;
      },
    });
    // The files name the displays by their keys as they are now.
    const screensChanged = (layout = true) => {
      void screenKeys?.read();
      if (layout) {
        live?.layoutChanged();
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
  // A first launch: 画质总档 by the machine, before her launch reads config.json; without GPU info in 3 s, the next launch tries.
  if (config) {
    const gpus = await qualityGpus(() => Promise.race([app.getGPUInfo('basic').then(gpuDevices, () => null),
      new Promise<null>((r) => setTimeout(() => r(null), 3000))]));
    const values = gpus === null ? {} : firstQuality(readObject(configPath), machineQuality(shellPlatform(), { cpu: cpus()[0]?.model ?? '', gpus }));
    if (Object.keys(values).length > 0) {
      try {
        saveSettings(configPath, values);
        log(`first launch quality ${String(values.render_quality)}`);
      } catch (e) {
        log(`first launch quality not saved: ${errorText(e)}`);
      }
    }
  }
  // Her launch place per display needs the helper's display keys.
  if (config && screenKeys && !(await screenKeys.ready(3000, () => placer?.placeAgain()))) {
    appendLog(config.supportDir, 'placement', 'PLACEMENT no display keys from the helper in 3 s: the launch takes no place per display');
  }
  rendererStart.launch();
  serve = makeServe();
  if (DEV_WEB !== null) log(`DEV_WEB pages from ${DEV_WEB}`);
  else if (process.argv.includes(DEV_WEB_FLAG)) log(`DEV_WEB ignored: ${CONTENTS !== null ? 'a packaged app' : 'not a loopback http origin'}`);
  protocol.handle(SCHEME, async (request) => {
    const dev = DEV_WEB === null ? null : await devWebResponse(DEV_WEB, request, (url, init) => net.fetch(url, init), log);
    if (dev) return dev;
    return serve ? serve(request.url) : new Response(null, { status: 404 });
  });
  // The panels' pages load from the scheme, and their ops are the main window's test cards' target.
  startDesktop();
  // Only macOS has privacy lists to drop the app into (platform/index.ts grantPrompts).
  if (helper && serve && grantPrompts()) {
    const ask = async <K extends HelperOp>(op: K, params: Record<string, unknown> = {}) => {
      const r = await helper.request(op, params);
      return r.ok ? r.result : null;
    };
    grantGuide = new GrantGuide({
      url: `${ORIGIN}/stack.html#/grant`,
      makeWindow: () => {
        const win = new BrowserWindow({ ...overlayOptions(), width: 100, height: 100,
          webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false } });
        makeOverlay(win, 'camera', macAddon);
        guardWebContents(win.webContents, 'stack', webGuard);
        return win;
      },
      register: (contents, page, panelOps) => pages.set(contents.id, { surface: 'stack', page, ops: panelOps }),
      unregister: (id) => pages.delete(id),
      get baseOps() { return overlayOps('grant'); },
      cursor: () => screen.getCursorScreenPoint(),
      workArea: (r) => screen.getDisplayMatching(r).workArea,
      settingsWindow: () => settingsWindowFrom(async (params) => (await ask('windows.list', params))?.windows),
      state: (kind) => readGrant({ helper, log }, kind),
      owner: async () => {
        const path = (await ask('permissions.owner'))?.app;
        if (typeof path !== 'string') return null;
        const icon = await nativeImage.createThumbnailFromPath(path, { width: 128, height: 128 }).catch(() => app.getFileIcon(path, { size: 'normal' }));
        return { path, name: basename(path, '.app'), icon };
      },
      drops: privacyListsTakeDrops(process.getSystemVersion()),
    });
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
    log: (line) => appendLog(config?.supportDir ?? supportDir, 'companion', line),
  });
  // Her own outfit changes, carried out as the menu's and answered with a receipt.
  if (looks && hostLink && agentdClient !== null) {
    const client = agentdClient;
    store?.subscribe(looksCommands({ looks, link: hostLink, post: (path, body) => client.request('POST', path, body),
      log: (line) => appendLog(config?.supportDir ?? supportDir, 'companion', line) }));
  }
  // agentd's card table room, sent to the renderer and answered with a receipt, with the cards overlay over it.
  if (hostLink && agentdClient !== null) {
    const client = agentdClient;
    const table = cardTable = new CardTable({ link: hostLink, overlay: () => cardsOverlay,
      character: () => (blockedStartup === null ? currentCharacterOf(switcher, hostLink, launched) : null),
      props: propsFile,
      fromC3: (b) => (cursorSpace ??= c3Space(screen)).rectFromC3(b),
      post: (path, body) => client.request('POST', path, body), get: (path) => client.json('GET', path),
      log: (line) => appendLog(config?.supportDir ?? supportDir, 'companion', line), notify: (text) => desktop?.notice(text) });
    store?.subscribe(table.feed);
    store?.onReload(() => void table.reload());
  }
  store?.subscribe((e) => inbox.receive(e));
  tray = new Tray(trayIcon(iconBitmap('normal')));
  tray.setToolTip(statusTitle(config?.supportDir ?? supportDir, DEFAULT_SUPPORT_DIR));
  // Windows has no title beside the icon; the tooltip (statusTitle) says 测试 there.
  // A test instance (config.json loaded, on another support dir than the installed app's) shows 测试 beside the icon.
  setTrayTitle(tray, () => (config && config.supportDir !== DEFAULT_SUPPORT_DIR ? i18n.t('appCommon:test') : ''));
  const space = c3Space(screen);
  // No context menu on Windows either: with one set Electron shows it itself on a right click.
  const click = (right: boolean, keys: { altKey?: boolean }, bounds: Rectangle) => {
    trayClick(trayClickOf(shellPlatform(), right, keys, bounds), {
      desktop, toPlacement: (b) => space.fromDip(b),
      popUpMenu: () => void savedDevMode().then((devMode) => tray?.popUpContextMenu(Menu.buildFromTemplate(trayContextMenu(shellPlatform(),
        { ...menus.state(), devMode }, { ...menus.ports(), checkUpdates })))),
      log: (line) => appendLog(config?.supportDir ?? supportDir, 'companion', line),
    });
  };
  tray.on('click', (e, bounds) => click(false, e, bounds));
  tray.on('right-click', (e, bounds) => click(true, e, bounds));
  // The Windows icon's colour follows the theme.
  if (themedTrayIcon()) nativeTheme.on('updated', () => menus.refreshIcon());
  menus.refreshIcon();
  // The theme before any window opens; the main window's glass again when the system's reduce transparency changes.
  applyAppearanceNow();
  nativeTheme.on('updated', applyAppearanceNow);
  // agentd reads the system's reduce motion from the behavior switches.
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
