// Electron main process: serves web/dist (from the repo with `--dev-web-server`, the vite dev server's pages) at
// agentic-complex-ui://app/, opens the main window, keeps a tray icon.
import {
  app, BrowserWindow, clipboard, crashReporter, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, powerMonitor, protocol, screen,
  session, shell, Tray, webContents,
  type NativeImage, type Rectangle, type WebContents,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { constants, cpus, homedir, release, totalmem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import routes from '../../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { appearanceOf, applyAppearance, glassSupported, mainWindowGround } from '../common/appearance.ts';
import { type ChildState, firstVoiceLaunch } from '../common/agentd.ts';
import { boot, BridgeFailure, handle, type Handler, type Reply, type Surface } from '../common/bridge.ts';
import { BRIDGE_BOOT, BRIDGE_INVOKE, FILES_ADOPT, FILES_PASTE, FILES_RELEASE, LANGUAGE_CHANNEL } from '../common/channels.ts';
import { i18n, setCharacterGender } from '../common/i18n.ts';
import { type ActionPlayed, type Box, boxContains, type UserFps } from '../common/c3.ts';
import { DesktopPlay, dictation, mainDesktopAction } from '../common/desktop-action.ts';
import { avatarHovered } from '../common/desktop-hover.ts';
import type { KeepClearRect } from '../common/keepclear.ts';
import type { CharacterModSettingsResponse } from '../../../../web/src/bridge/agentd-routes.generated.ts';
import { packageSettings } from '../common/looks.ts';
import { type Point, WEAPON } from '../common/placement.ts';
import {
  componentStoreDir, type Config, IDS, isVoice, launchCharacter, leavesService, statusTitle,
} from '../common/config.ts';
import { SharedSource } from '../common/push.ts';
import { Inbox, MENU_ROUTES, processStatus } from '../common/menus.ts';
import { hookCommand } from '../common/onboarding.ts';
import { ChildFaults } from './child-faults.ts';
import { configStore } from './config-store.ts';
import { PageSession } from '../common/page.ts';
import { oneChatSwitch, PLUGIN_IDS, pluginsInUse, readsOn, shellPlan, type Subsystem } from '../common/plugins.ts';
import { DEV_WEB_FLAG, devWebServer } from '../common/dev-web.ts';
import { type LookWindow, PushToTalk, replyLocale, voiceFrontWindow } from '../common/push-to-talk.ts';
import { afterSeconds, sleep } from '../common/sleep.ts';
import { startInstalls } from '../common/start-installs.ts';
import { componentOf, Downloads } from '../common/downloads.ts';
import { wishFile } from './component-wishes.ts';
import { parseJson } from '../common/json.ts';
import { diagVoicePids, RuntimeState, ttsView, type ServiceView } from '../common/runtime.ts';
import { lookConfig, savedDances } from '../common/dances.ts';
import { captureMode, current, danceCacheBytes, desktopHotkeys, settingValues, stayInPlace, windowHotkeys } from '../common/settings.ts';
import { CharacterSwitch } from '../common/switch.ts';
import { ORIGIN, SCHEME } from '../common/ui.ts';
import { AgentdClient, FeedClient } from './agentd/client.ts';
import { agentdForwarding } from './agentd/forward.ts';
import { AgentStore } from './agentd/store.ts';
import { AgentdSupervisor } from './agentd/supervisor.ts';
import { annotationFeed } from './annotation-overlay.ts';
import { AxWatchMux } from './attention/ax-watch.ts';
import { BlacklistFile, stopAwarenessOfOnlyListed } from './attention/blacklist.ts';
import { shellAttention } from './attention/shell.ts';
import { shellRecorders, shellWatchers, windowsOnlyOf } from './attention/watchers.ts';
import { desktopPoses, photoPoses } from './camera/pose.ts';
import { shellCamera } from './camera/shell.ts';
import { type DanceCommands, danceCommands } from './commands/dance.ts';
import { looksCommands } from './commands/looks.ts';
import { settingsCommands } from './commands/settings.ts';
import { CardTable, propsPackage } from './commands/table.ts';
import { compose, type Composition } from './components.ts';
import {
  configPathFromArgs, DEFAULT_AGENTD_STATE_DIR, DEFAULT_SUPPORT_DIR, drawn, loadConfig, quitAfterFromArgs, supportDirOf, unloadedConfig, watchConfig, windowsOfFromArgs,
} from './config.ts';
import { CompanionWatch } from './context/companion-watch.ts';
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
import { DesktopAssembly } from './desktop/assembly.ts';
import { type GroupPorts, PanelGroup } from './desktop/group.ts';
import { trayClick } from './desktop/tray.ts';
import { devWebResponse } from './dev-web.ts';
import { saveAt, savesDone } from './files.ts';
import { DropHandover, opsDance } from './handover/drop.ts';
import { dragRelease } from './handover/window.ts';
import { HotkeyRecorder } from './hotkeys/record.ts';
import { type DanceHotkey, type ShellHotkeys, shellHotkeys, unregisteredHotkeys } from './hotkeys/shell.ts';
import { recordCrashes } from './crash.ts';
import { interactionShell } from './interaction/shell.ts';
import { appendLog, flushErrors, flushLogs, logPath, recordError, setErrorBuild, slip } from './log.ts';
import { reloadOnceGone, startupWindow } from './main-window.ts';
import { shellMainWindow } from './main-window-shell.ts';
import { messageBoxes } from './message-box.ts';
import { appMenu } from './menus/app.ts';
import { SettingsChanges } from './menus/items.ts';
import { iconFile } from './menus/icon.ts';
import { shellMenus } from './menus/shell.ts';
import { trayContextMenu } from './menus/tray.ts';
import { SystemNotifier } from './notify/system.ts';
import { onboardingWindow } from './onboarding/window.ts';
import { adoptPasted, adoptPaths, dropOldPasted, filePage, SCOPE_FILE_TYPES } from './ops/adopt.ts';
import { bundleBuild } from './ops/app.ts';
import { dropImportFiles, endLiveFollows, finishUndo, importMotion, stopTools as stopCharacterTools } from './ops/character.ts';
import { Dances, isDance } from './dances.ts';
import { reloadAvatar } from './ops/holding.ts';
import { watch } from './ops/events.ts';
import { markSeen, seenIn } from './ops/guide.ts';
import { type OpsContext, registry, unloadedRegistry } from './ops/index.ts';
import { ObservationControl } from './ops/observation.ts';
import { helperStatus, openSettings } from './ops/permissions.ts';
import { finishSaves } from './ops/services.ts';
import { avatarDir, saveSettings, tellAgentd } from './ops/settings.ts';
import { coalescedRestart, cutOff, ProcessHistory } from './ops/supervisor.ts';
import { runAgentdTool, stopTools as stopRunningTools } from './ops/tools.ts';
import { HelperSupervisor } from './helper/supervisor.ts';
import { WorkspaceWatch } from './helper/workspace.ts';
import { countedIn, danceKey, danceLibraryChanged, playlistSides, stopMaking } from './ops/avatar.ts';
import { Overlays } from './overlays.ts';
import {
  nodePorts, type PackagedLaunch, packagedConfigPath, packagedContents, preparePackaged, type PreparingView, webRoot,
} from './packaged.ts';
import { AvatarPlacer } from './placement/controller.ts';
import { forgetAppearance, lastCharacter, photoFolder, pickFolder, type PickKind, savedDisplayKeys, savePhotoFolder, savePickFolder, saveUpdateTold, updateTold } from './placement/store.ts';
import {
  c3Space, captureBounds, fileFilter, filesOrFolderProperties, forgetLoginItem, helperExecutable, makeOverlay, openAtLogin, type Overlay,
  overlayOptions, picturesFolder, playAlert, previewAddon, processAlive, protectOverlays, pythonFlags, raiseOverlays, setNotificationId, shellPlatform, singletonLockHeld, usesSenseVoice,
  traits, watchForeground,
} from './platform/index.ts';
import { dipRect, displayCache, DisplayKeys, placementScale } from './platform/screens.ts';
import { pictureEffects, previewLook, renderSettings } from '../common/camera-model.ts';
import { PreviewController, opFailureRecord } from './preview/controller.ts';
import { loadMotionLibrary } from './preview/library.ts';
import { activeDevice, PipeTransport } from './preview/pipe.ts';
import { macTransport, WindowPreview } from './preview/window.ts';
import { LookThumbs } from './renderer/look-thumbs.ts';
import { logFrames } from './renderer/frame-log.ts';
import { HostLink, hostPipePath, hostSocketPath } from './renderer/link.ts';
import { AvatarLooks, linkSwitchPorts, rememberedLooks } from './renderer/looks.ts';
import { rendererReports } from './renderer/reports.ts';
import { CaptureExclusion } from './renderer/captures.ts';
import { followDanceLook } from './renderer/dance-look.ts';
import { sendLiveRender } from './renderer/saved.ts';
import { RendererSupervisor } from './renderer/supervisor.ts';
import { TableGuests } from './renderer/table-guests.ts';
import { catalogPackage, UnloadablePackages } from './renderer/unloadable.ts';
import { ownLooks, Roster } from './roster.ts';
import { diskFreeBytes, singleInstance } from './single-instance.ts';
import { TitleOverlay, titleScreen } from './title/overlay.ts';
import { ServiceSupervisor } from './services/supervisor.ts';
import { uiServer, type UiServe } from './ui-scheme.ts';
import { osName, SQLITE_ERRORS } from '../common/report.ts';
import { MachineLog, machineOf, MEMORY } from './machine-log.ts';
import { faultOf } from '../../../../protocol/errors/fault.ts';
import { REPORTING, Reports, reportsOn } from './reports.ts';
import { githubManager, packedRelease, type UpdateChannel, updateFault, Updater } from './updater.ts';
import { velopackStartup } from './velopack.ts';
import { installedWindowsLauncher, windowsDesktopShortcut } from './platform/windows-installation.ts';
import { removeBrowserHost } from './platform/old-browser-host.ts';
import { regExe } from './platform/registry.ts';
import { portableWindowsCopy, registerNotifications } from './platform/windows-notifications.ts';
import { guardWebContents, type WebGuardPorts } from './web-guard.ts';
import { currentCharacterOf, handleNudge, handleSettingsChanged, pagesRoot } from './wiring.ts';
import { uiLanguage, type UiLanguage } from '../../../../protocol/i18n/language.mts';
import { CARD_TABLE } from '../../../../protocol/ui-bridge/components.mts';
import { DOWNLOAD_ID, type Gift, GIFTS_FILE, type PressPhase } from '../../../../protocol/ui-bridge/desktop.mts';
import { asObject, errorText } from '../../../../protocol/ui-bridge/values.mts';
import { SERVICE_IDS, type ServiceId, UPDATE_MESSAGE } from '../../../../protocol/ui-bridge/shell.mts';

// Before any other startup code: a Velopack hook run (--veloapp-*) must exit without taking the lock, a window or a child.
// Auto-apply is disabled here so a second launch never spawns Update.exe/UpdateMac over a running instance; it runs below
// only after singleInstance() acquires the lock.
const windowsLauncher = installedWindowsLauncher();
let velopackFailure = await velopackStartup(undefined, windowsLauncher
  ? () => forgetLoginItem(app, windowsLauncher)
  : undefined);

/** Put in by build.mjs: the checkout's commit, the release profile's UI art and game UI art directories relative to the
 *  checkout, and the GitHub repository whose releases update the app. */
declare const AAC_BUILD_GIT: string | undefined;
declare const AAC_UI_ART: string | undefined;
declare const AAC_GAME_UI: string | undefined;
declare const AAC_UPDATE_REPO: string | undefined;
/** build.mjs: what a report may name of agentd, and where reports go. */
declare const AAC_AGENTD_SOURCES: { files: string[]; types: string[]; routes: string[]; models: string[] };
declare const AAC_REPORTS: { url: string; anywhere: boolean };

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
const APP_DIR = resolve(import.meta.dirname, '../..');

/** For the polls that only look at a few flags: the cached object itself, frozen (ConfigStore.peek). */
const peekObject = () => configStore.peek(configPath) ?? {};
const readObject = () => configStore.read(configPath) ?? {};
const settingsNow = (saved = peekObject()) => current(settingValues(saved), null, shellPlatform(), {}, PACKED_UPDATE_CHANNEL).values;

const RESOURCES = process.resourcesPath;
const CONTENTS = packagedContents(RESOURCES);
const PACKED = packedRelease(dirname(process.execPath));
/** 更新渠道 while none is saved; null for a launch from the repository. */
const PACKED_UPDATE_CHANNEL: UpdateChannel | null = CONTENTS === null ? null : PACKED?.channel.endsWith('-beta') ? 'beta' : 'stable';
const propsFile = () => (composition === null ? propsPackage(resolve(import.meta.dirname, '../../..'), process.env.AAC_PROPS) : composition.cardTable);
/** The game UI art; null in an app without it. */
const gameUiDir = () => (packaged === null ? GAME_UI : join(packaged.webRoot, 'game-ui'));
/** A folder of the game UI art for the renderer; null without it. */
const rendererArt = (name: string) => () => {
  const art = gameUiDir(), folder = art && join(art, name);
  return folder && existsSync(folder) ? folder : null;
};
/** The talk window's glass (CommFloat.module.css `.glass`): its picture and the slices in points. */
const glassMask = () => ({ file: join(gameUiDir() ?? '', 'kit/bg_sns_tweet_decorate_11.png'), top: 10, left: 10.5, bottom: 11, right: 94.5 });
const after = (ms: number, fn: () => void) => afterSeconds(ms / 1000, fn);
/** Off with `--no-attention` (test and host runs): no window, input or screen of the user's is read, no hot key taken. */
const readsUser = !process.argv.includes('--no-attention');
/** `--windows-of <pid>` beside `--no-attention`: she meets the windows of that process and no others. */
const windowsOf = readsUser ? null : windowsOfFromArgs(process.argv);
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
const supportDir = supportDirOf(configPath);
const companionLog = (line: string): void => appendLog(supportDir, 'companion', line);
const BUILD_GIT = typeof AAC_BUILD_GIT === 'string' ? AAC_BUILD_GIT : '', BUILD = bundleBuild(CONTENTS, companionLog, shellPlatform());
const BUILD_ID = `${app.getVersion()}${BUILD && `-${BUILD}`}+${BUILD_GIT}`;
setErrorBuild(BUILD_ID, supportDir);
const hostlinkLog = (line: string): void => appendLog(supportDir, 'hostlink', `HOSTLINK ${line}`);
const log = (line: string): void => appendLog(supportDir, 'web-main', line);
const CAPTURE_DIR = join(picturesFolder(app), 'Agentic Complex');
// Chromium's profile stays with the support dir, so a `--config` run touches nothing of the installed app.
app.setPath('userData', join(supportDir, 'electron'));
for (const [name, value] of traits().chromiumSwitches) app.commandLine.appendSwitch(name, value);
// A server can ask Chromium to report failed requests to it elsewhere, with the user's language and system: Cloudflare does.
app.commandLine.appendSwitch('disable-features', 'NetworkErrorLogging,Reporting');
let started = () => {};
const shellStarted = new Promise<void>((resolve) => { started = resolve; });
// One instance per support dir, taken before the packaged launch writes anything; a later launch shows the main window.
if (!singleInstance({ requestLock: () => app.requestSingleInstanceLock(),
  on: (event, listener) => app.on(event as 'second-instance', listener),
  ready: shellStarted, showMain: () => mainWindow.open(), appPath: app.getAppPath(),
  log: companionLog, freeBytes: () => diskFreeBytes(app.getPath('userData')),
  language: () => uiLanguage(readObject().ui_language, app.getPreferredSystemLanguages()),
  lockHeld: () => singletonLockHeld(app.getPath('userData')), alert: (title, detail) => dialog.showErrorBox(title, detail) })) process.exit(0);
recordCrashes(supportDir, app, crashReporter, BUILD_ID);
const childFaults = new ChildFaults(supportDir);
// Sole instance for this support dir: now safe to apply any downloaded update waiting for next launch.
if (velopackFailure === null && !explicitConfig && PACKED !== null) {
  velopackFailure = await velopackStartup(undefined, undefined, settingsNow().update_channel as UpdateChannel);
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
        fullscreenable: false, title: 'Agentic Complex', ...traits().preparingWindow, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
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
/** The platform addon: on macOS the preview's Mach rendezvous with the renderer, the desktop panels' `setPreventsActivation` and
 *  the message boxes, on Windows the preview's shared textures and the foreground our windows give back; on both the blurred
 *  desktop under a page. */
const nativeAddon = previewAddon(join(import.meta.dirname, 'native/preview.node'));
const macAddon = nativeAddon && 'mac' in nativeAddon ? nativeAddon.mac : null;
const messageBox = messageBoxes(macAddon, (options) => dialog.showMessageBox(options));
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
    void messageBox({ type: 'warning', message: i18n.t('appMain:configReset.title'), detail: i18n.t('appMain:configReset.detail'),
      buttons: [i18n.t('appMain:dialog.ok'), i18n.t('appMain:configReset.show')], defaultId: 0, cancelId: 0 })
      .then((button) => { if (button === 1) shell.showItemInFolder(setAside); });
  }
}
if (bootstrapError !== null) recordError(supportDir, { component: 'shell', code: 'startup_failed', message: 'shell', detail: errorText(bootstrapError),
  stage: 'startup', fault: faultOf(bootstrapError) });
let composition: Composition | null = packaged?.composition ?? null;
function recompose(c: Config): Config {
  if (composition === null) return c;
  const platform = shellPlatform(), table = composition.cardTable;
  composition = compose({ resources: RESOURCES, platform, store: componentStoreDir(c.agentdStateDir, platform), log: companionLog });
  // The renderer has the card table it was launched with.
  if (composition.cardTable !== table) void renderer.restart();
  return { ...c, ...composition.paths };
}
const readConfig = () => loadConfig(configPath, shellPlatform(), composition?.paths);
const runtime = new RuntimeState();
const config = ((): Config => {
  try {
    if (bootstrapError !== null) throw bootstrapError;
    const moved = oneChatSwitch(peekObject());
    if (moved) configStore.update(configPath, () => moved);
    const loaded = readConfig();
    return stopAwarenessOfOnlyListed(configPath, join(loaded.agentdStateDir, 'blacklist.json')) ? readConfig() : loaded;
  } catch (e) {
    companionLog(`ERROR config ${errorText(e)}`);
    runtime.set({ configError: errorText(e) });
    return unloadedConfig(supportDir);
  }
})();
const blacklistPath = join(config.agentdStateDir, 'blacklist.json');
/** Why config.json did not load: every part below is there, none starts, and the pages have unloadedRegistry's ops. */
const configError = runtime.snapshot().config_error;
// Before anyone reads her look: the app may have ended between an undo and this.
if (configError === null && config.characterCatalog) {
  try {
    finishUndo({ path: configPath, supportDir }, config.characterCatalog);
  } catch (e) {
    companionLog(`ERROR undo not finished, tried again before the next library change: ${errorText(e)}`);
  }
}
if (configError === null) {
  try {
    finishSaves({ path: configPath, supportDir });
  } catch (e) {
    companionLog(`ERROR voice token set aside by an unfinished save, tried again at the next start: ${errorText(e)}`);
  }
}
/** The packages that did not load in this run. */
const unloadable = config.characterCatalog ? new UnloadablePackages(catalogPackage(config.characterCatalog)) : null;
const childCharacter = (c: Config) => launchCharacter(c, lastCharacter(c.supportDir), (id) => unloadable?.has(id) === true);
/** Opens the main window, as it was open before the restart below. */
const SHOW_MAIN = '--show-main';
if (bootstrapError === null) watchConfig(configPath, readConfig, configError, (error) => {
  if (error !== null) companionLog(`ERROR config ${error}`);
  if (configError === null) {
    runtime.set({ configBroke: error });
    // The pages read what is saved again.
    settingsChanges.send({ ids: [] });
    return;
  }
  if (error !== null) {
    runtime.set({ configError: error });
    return;
  }
  // Every part takes the config it was made with, so a config.json put right starts the app again; nothing of it runs yet.
  companionLog('config.json loads again: restarting');
  const args = process.argv.slice(1).filter((arg) => arg !== SHOW_MAIN);
  app.relaunch({ args: mainWindow.window?.isVisible() ? [...args, SHOW_MAIN] : args });
  app.quit();
});
let agentdState: ChildState = { kind: 'stopped' };
let helperState: ChildState = { kind: 'stopped' };
let rendererState: ChildState = { kind: 'stopped' };
let launched = childCharacter(config);
let catalogCharacters = config.characters;

const transport = traits().c3Transport;
const runtimePath = join(config.agentdStateDir, 'ui-runtime.json');
const agentdClient = new AgentdClient(runtimePath);
const runningClient = new AgentdClient(runtimePath, 5);
const roster = new Roster(agentdClient, rosterRead);
const agentdRunning = (): boolean => supervisor.ready;
const forwarding = agentdForwarding({
  post: agentdPost(agentdClient), log: hostlinkLog, agentdRunning,
  characters: () => ({ shown: hostLink.currentCharacter, agentd: switcher.view.agentd }),
});
const space = c3Space(screen), toDip = dipRect(screen, shellPlatform());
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
  const s = placer.anchorSample(), r = s.visual ?? s.body;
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
  makeWindow: overlayWindow, ops: () => stackOps().shared, toDip, fromC3: space.rectFromC3, screens: space.screens, figure: avatarFigure, mouseDowns: presses, through: () => gameDriven,
  register: (contents, page, overlayOps) => pages.set(contents.id, { surface: 'stack', page, ops: overlayOps }),
  unregister: (id) => pages.delete(id),
});
const reports = rendererReports({
  agentd: agentdClient, agentdRunning, settings: readObject,
  dockOpen: () => desktop?.holdsWalks ?? false,
  weaponHidden: () => hostLink?.hiddenLayers.includes(WEAPON) ?? false,
  log: hostlinkLog,
  speechChanged: () => collaboration.speaks(hostLink.speaking),
  ownLine: (goesOn) => camera.ownLine(goesOn),
  playbackChanged: () => desktop?.pushState(),
  motionEdits: (character, edits) => hostLink?.saveMotionEdits(character, edits),
  dressed: (character) => hostLink.dressed(character),
  withBodyState: forwarding.withBodyState,
});
const drops = new DropHandover({
  desktop: () => desktop && { addDrop: (items, truncated) => desktop!.source.addDrop(items, truncated), notice: (text, receipt) => desktop!.notice(text, receipt) },
  importMotion: (files) => importMotion(mainCtx!, async () => files),
  dance: (paths) => opsDance(mainCtx!, openMainAt)(paths),
});
const hostSettings = {
  transport, pid: process.pid, build: { version: app.getVersion(), git: (typeof AAC_BUILD_GIT === 'string' && AAC_BUILD_GIT) || 'unknown' },
  fps: () => {
    const s = settingsNow();
    return { userFps: Number(s.render_fps) as UserFps, batteryLow: s.battery_low_fps as boolean };
  },
  log: hostlinkLog,
};
/** The last call a page made, for the line of a main-loop stall. */
let pageCall = { op: 'no page call', at: 0 };
const danceLook = (id: string) => lookConfig(savedDances(peekObject()).shelf.looks[id]);
const hostLink = new HostLink({
  ...hostSettings,
  doing: () => `${pageCall.op} ${Math.round(performance.now() - pageCall.at)} ms before`,
  dance: (character, id, signal) => {
    if (!isDance(id)) return null;
    const folder = danceFolder(character, id, signal);
    // The dance page says so itself.
    if (folder instanceof Promise && !mainWindow.window?.isFocused()) void danceNotice('danceMaking', id);
    return folder;
  },
  danceLook, danceView: (id) => savedDances(peekObject()).shelf.views[id] ?? null,
  path: transport === 'pipe' ? hostPipePath(supportDir) : hostSocketPath(supportDir, process.getuid?.() ?? 0),
  defaultCharacter: () => childCharacter(config) || null,
  recordError: (e) => recordError(supportDir, e),
  onAvatarShown: () => {
    shownAt = performance.now();
    raiseOverlays();
  },
  onBehaviorReceipt: forwarding.onBehaviorReceipt, onMotionState: forwarding.onMotionState, onUnitState: forwarding.onUnitState,
  onBodyState: forwarding.onBodyState, onBodyAction: forwarding.onBodyAction,
  onActionPlayed: (m) => { if (!programDances?.owns(m.play_id)) forwarding.onActionPlayed(m); },
  onUserPlay: forwarding.onUserPlay, onMotionRequest: forwarding.onMotionRequest, onReaction: forwarding.onReaction, onDragBegin: forwarding.onDragBegin,
  onGarments: forwarding.onGarments,
  ...reports.options,
  onClick: (e) => interaction.click(e),
  onRightDrag: (e) => interaction.rightDrag(e),
  onDrop: (d) => drops.drop(d),
  onDragRelease: (at, excludedPids) => {
    if (readsUser) void dragRelease({ helper, settings: readObject, helperY: traits().helperY,
      mainHeight: () => screen.getPrimaryDisplay().bounds.height, desktop: () => desktop }, at, excludedPids);
  },
  onPoseState: (s) => camera.poses.state(s), onCameraGesture: (g) => camera.camera.gesture(g),
  remembered: rememberedLooks(supportDir, configPath),
  worn: {
    by: (id) => config.worn.find((w) => w.id === id)?.by ?? null,
    lost: (character, model, failure, restart) => {
      unloadable?.record(model, failure);
      forgetAppearance(supportDir, character);
      companionLog(`AVATAR model ${model} of ${character} did not load: ${failure.code}: ${failure.detail ?? ''}`);
      desktop?.source.addFailure('look-lost', i18n.t('appMain:character.lookLost', { name: config.worn.find((w) => w.id === model)?.name ?? model }));
      if (restart) void renderer.restart();
    },
  },
  ...((readsUser || windowsOf !== null) && { onSurfaceTrack: (e): void => watchers?.track(e) }),
});
logFrames(hostLink, settingsNow, hostlinkLog);
hostLink.on(reports.linkEvent);
hostLink.on((e) => { if (e.kind === 'lost') forwarding.linkLost(); });
const looks = new AvatarLooks({ link: hostLink, supportDir, configPath,
  worn: (character) => config.worn.filter((w) => w.by === character),
  own: (character) => ownLooks(roster.of(character)),
  reload: () => reloadAvatar({ switcher, preview }), held: () => switcher.held,
  switchesOf: async (character) => {
    const reply = await agentdClient.json('GET', `/characters/${character}/mod-settings`).catch(() => null);
    return reply?.status === 200 ? (reply.body as unknown as CharacterModSettingsResponse).appearances : null;
  },
  garmentsChanged: () => desktop?.pushState(),
  // The pages read what is saved again.
  turned: () => settingsChanges.send({ ids: [] }),
  log: companionLog });
looks.start();
const lookThumbs = new LookThumbs({ dir: join(supportDir, 'look-thumbs'), link: hostLink,
  effects: () => pictureEffects(renderSettings(readObject(), shellPlatform())), log: companionLog });
const camera = shellCamera({ link: hostLink, configPath,
  save: (values) => saveSettings(configPath, values), settingsChanged: (keys) => settingsChanges.changed(keys),
  restartAvatar: () => { void renderer.restart(); },
  figure: avatarFigure, standing: () => placer,
  overlay: (target) => overlays.makeCamera(target),
  notice: (text, receipt) => desktop?.notice(text, receipt),
  log: companionLog });
const play = new DesktopPlay();
hostLink.on((e) => {
  const changed = e.kind === 'lost' ? play.lost() : e.kind === 'message' && e.message.type === 'action_played' && play.played(e.message as ActionPlayed);
  if (changed || e.kind === 'hello' || e.kind === 'lost' || e.kind === 'performing') desktop?.pushState();
});
const sendRender = (keys: string[]) => sendLiveRender(hostLink, readObject(), keys, () => { void renderer.restart(); }, companionLog);
const desktopLook = followDanceLook(hostLink, () => sendRender(['dance_lists']));
let programDances: DanceCommands | null = null;
let cardTable: CardTable | null = null;
const tableGuests = new TableGuests({
  host: hostSettings, window: () => hostLink.avatarWindowNumber,
  ...(traits().rendererExcludesCapture && { captureMode: () => leftOut() }),
  launch: () => ({
    config, settings: readObject, state: () => configStore.read(join(supportDir, 'state.json')) ?? {},
    placement: () => placer.launchPlacement(shownCharacter() ?? childCharacter(config)), captureDir: CAPTURE_DIR, platform: shellPlatform(), props: propsFile,
    picture: rendererArt('picture'),
  }),
  changed: () => helper.ownPidsChanged(),
  failed: () => desktop?.notice(i18n.t('appMain:desktop.tableGuestFailed')),
});
const annotations = annotationFeed({ hidden: () => hostLink.hidden, overlay: () => overlays.annotation,
  point: (ids) => watchers?.point(ids), log: companionLog });
const renderer = new RendererSupervisor({
  config, reload: readConfig, settings: readObject, state: () => configStore.read(join(supportDir, 'state.json')) ?? {},
  character: () => childCharacter(config),
  placement: (character) => placer.launchPlacement(character), link: hostLink,
  captureDir: CAPTURE_DIR, platform: shellPlatform(), previewRendezvous: () => macAddon?.rendezvous(), props: propsFile,
  bustScenes: rendererArt('bust-window'), picture: rendererArt('picture'), cursors: rendererArt('cursor'),
  onStatus: (state) => {
    rendererState = state;
    if (state.kind === 'running') captures?.started();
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
  onStatus: (view) => {
    runtimeChanged();
    // Its address did not answer yet when agentd took it. An agentd that does not run asks it at its start.
    if (isVoice(id) && view.state?.kind === 'running') void agentdClient.request('POST', '/voice/reset', {}).catch(() => {});
  },
})]));
/** 重启后台, 重启子进程 and a saved record start the services (all, or `only`) again with config.json read again; a
 *  settings save (`changed`) only those of `ids` config.json changed. */
function restartServices(what: string, only?: ServiceId | 'changed', ids: readonly ServiceId[] = SERVICE_IDS): void {
  let fresh: Config;
  try {
    fresh = readConfig();
  } catch (e) {
    companionLog(`restart ${what}: config.json unreadable: ${errorText(e)}`);
    return;
  }
  for (const [id, service] of services) {
    if (only === 'changed') void (ids.includes(id) && service.restartIfChanged(fresh));
    else if (only === undefined || id === only) void service.restart(fresh);
  }
}
let voiceAsked = false;
const supervisor = new AgentdSupervisor({
  config, reload: () => recompose(readConfig()), pythonFlags: PYTHON_FLAGS,
  // One list for every version of the app; agentd offers what this one can run.
  ...(typeof AAC_UPDATE_REPO === 'string' && PACKED !== null
    && { componentIndex: `${AAC_UPDATE_REPO}/releases/download/downloads/components-index.json` }),
  character: childCharacter, appVersion: app.getVersion(), build: BUILD_ID,
  privacyConfigPath: configPath, uiLanguage: uiLanguageNow, sharedStickers: rendererArt('stickers'), resolveProxy: (url) => session.defaultSession.resolveProxy(url),
  putProxies: (proxies) => agentdClient.request('PUT', '/network/proxies', proxies).then((r) => r.status === 204, () => false), onStatus: (state) => {
    agentdState = state;
    runtimeChanged();
    // After the state: a page that waits for the end reads there how it ended.
    agentdRestart.over(state.kind);
    if (state.kind !== 'running') downloads.agentdGone();
    void roster.agentdIs(state.kind);
    if (!supervisor.coming) renderer.startIfStopped();
    // Before agentd first runs there is no ui-runtime.json; connecting earlier only grows the reconnect backoff.
    if (state.kind === 'running') {
      store.start();
      void seedTts(state);
      void switcher.agentdReady().then(() => {
        if (agentdState !== state) return;
        pushToTalk?.refreshLocale();
      });
      downloadNeeded();
      void observation.load().then(() => menus.refreshIcon());
      reports.agentdReady();
      forwarding.agentdReady();
      // One picked while agentd was starting did not reach it.
      void agentdClient.json('POST', '/settings/changed', { ui_language: uiLanguageNow() }).catch((e: unknown) => log(`display language not sent: ${errorText(e)}`));
      if (hotkeysReading !== null) syncHotkeys();
      // A first launch: her voice by whether it would be slow on this machine, asked once per app run.
      if (!voiceAsked) {
        voiceAsked = true;
        void firstVoiceLaunch({ agentd: agentdClient, read: readObject, save: (values) => saveSettings(configPath, values) }).then((on) => {
          if (on === null) return;
          log(`first launch voice ${on ? 'on' : 'muted: it would be slow on this machine'}`);
          settingsChanges.changed(['mute', 'plugins.voice']);
        }, (e) => log(`first launch voice not set: ${errorText(e)}`));
      }
    }
    desktop?.agentd(state.kind === 'running');
    if (state.kind === 'running') readDailies();
    else {
      annotations.clear();
      // Told again once agentd runs, if one still does.
      takeDailies({ dailies: [] });
    }
    control?.agentd(state.kind === 'running');
    syncPlugins();
  },
});
/** What works for a plug-in, started or stopped by whether agentd runs and the plug-in is on. */
function syncPlugins(): void {
  const running = agentdState.kind === 'running', talks = running && plan().has('pushToTalk');
  pushToTalk?.agentd(talks);
  hotkeys?.talk(talks && pushToTalk !== null);
  hotkeys?.dance(pluginsNow().dance);
  desktop?.pushState();
  syncAttentionDemand();
  context?.agentd(running && plan().has('context'));
  companion?.agentd(running && pluginsNow().watch_together);
  if (!running || !pluginsNow().screen_live) collaborate.cancelStart();
  live?.agentd(running);
  const capture = pluginsNow().motion_capture;
  if (!capture) mocap.clearSources();
  if (!running || !capture) endLiveFollows();
  recorders?.agentd(running);
}
/** agentd has read config.json's voice engine and its service again. */
function voiceTaken(): void {
  try {
    supervisor.takeVoice(readConfig());
  } catch (e) {
    companionLog(`voice engine: config.json unreadable: ${errorText(e)}`);
  }
}
/** Whether agentd goes on sending to a service that config.json no longer names; not for a config.json that does not load. */
function leftService(): boolean {
  try {
    return leavesService(supervisor.running, readConfig());
  } catch {
    return false;
  }
}
const agentdRestart = coalescedRestart((full) => {
  void supervisor.restart().then((began) => {
    if (began) return;
    agentdRestart.over('failed');
    // It was told that this one stops.
    void roster.agentdIs(agentdState.kind);
  });
  restartServices('backend', full ? undefined : 'changed');
}, async () => {
  if (agentdState.kind !== 'running' || readsOn(supervisor.plugins, pluginsNow()) || leftService()) return [];
  const found = await cutOff(runningClient);
  // What the user is saying is lost with agentd too.
  return [...new Set(pushToTalk?.speaking ? [...found, 'reply' as const] : found)].filter((what) => what !== 'live' || pluginsNow().screen_live);
}, (restarting, restartWaits) => runtime.set({ restarting, restartWaits }));
let downloading = 0, downloadsListed = false;
const downloads: Downloads = new Downloads((listed) => {
  downloadsListed = listed.length > 0;
  syncAttentionDemand();
  overlays.downloads?.list(listed);
  if (downloading === downloads.running) return;
  downloading = downloads.running;
  desktop?.pushState();
});
const installs = startInstalls({
  agentd: agentdClient, used: () => composition?.inUse ?? null, saved: () => settingValues(readObject()), wait: sleep, log: companionLog,
  save: (values) => { saveSettings(configPath, values); settingsChanges.changed(Object.keys(values)); }, wishes: wishFile(supportDir, companionLog),
  changed: (list) => { runtime.set({ installs: list }); downloads.installs(list); }, installed: (ids) => downloads.installed(ids), restart: (what) => agentdRestart.restartSoon(what),
  recompose: (keys) => {
    recompose(config);
    if (keys.length > 0) void tellAgentd(mainCtx!, keys).then(() => settingsKeysChanged(keys));
  },
});
/** Downloads what a choice that is on needs, while this agentd runs. */
function downloadNeeded(): void {
  const state = agentdState;
  installs.run(() => agentdState === state).catch((e: unknown) => companionLog(`components a choice needs not downloaded: ${errorText(e)}`));
}
const pluginsNow = (saved = peekObject()) => pluginsInUse(supervisor.plugins, asObject(saved.plugins));
const plan = (): ReadonlySet<Subsystem> => shellPlan(pluginsNow());
watchForeground(nativeAddon);
const blurAddon = nativeAddon && ('mac' in nativeAddon ? nativeAddon.mac : nativeAddon.win);
/** `blurAddon` can blur now: always on macOS, on Windows once its addon said so. */
let blurs = macAddon !== null;
if (nativeAddon && 'win' in nativeAddon) {
  nativeAddon.win.watchBlur((can) => {
    blurs = can;
    desktop?.pushState();
  });
}
const previewTransport = nativeAddon && ('mac' in nativeAddon ? macTransport(nativeAddon.mac) : new PipeTransport({
  addon: nativeAddon.win, link: hostLink, pid: () => renderer.pid, log,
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
}));
const preview = previewTransport ? new PreviewController({
  view: new WindowPreview({ transport: previewTransport, window: () => mainWindow.window, log }),
  // By the package of the body she has: the page shows her as the desktop does.
  avatar: () => {
    const character = shownCharacter() || null, body = character && hostLink.dressed(character);
    return { character: body, appearance: body === character ? hostLink.currentAppearance : null, hiddenLayers: hostLink.hiddenLayers };
  },
  library: (id) => loadMotionLibrary(roster, id, shellPlatform()),
  modSettings: (id) => {
    const character = config.worn.find((w) => w.id === id)?.by ?? id;
    return packageSettings(looks.modSettings(character), character, id, (look) => config.worn.some((w) => w.id === look));
  },
  look: (dance, tried) => previewLook(renderSettings({ ...readObject(), ...(dance !== null && danceLook(dance)), ...lookConfig(tried) }, shellPlatform())),
  dance: (character, id, signal) => danceFolder(character, id, signal),
}) : null;
const danceVolume = () => renderSettings(readObject(), shellPlatform()).dance_volume as number;
preview?.setVolume(danceVolume());
const shownCharacter = () => currentCharacterOf(switcher, hostLink, launched);
/** The renderer restart after a package write; the preview keeps each action's old bundle until told. */
const restartAfterPackageChange = () => { void renderer.restart(); preview?.packagesChanged(); };
// Before the switcher's: it asks who else loads.
hostLink.on((e) => { if (e.kind === 'character') unloadable?.follow(e.event); });
const saysStandIn = (id: string) => desktop?.source.addFailure('stand-in',
  i18n.t('appMain:character.standIn', { name: characterName(id), other: characterName(launched) }));
const switcher = (() => {
  const sw = new CharacterSwitch(linkSwitchPorts({
    link: hostLink, supportDir, agentd: agentdClient,
    agentdRunning, restartAvatar: (id) => renderer.restartAs(id),
    restartAgentd: () => { void supervisor.restart(); },
    passOver: (id, failure, byAgentd) => {
      if (byAgentd) unloadable?.record(id, failure);
      launched = childCharacter(config);
      companionLog(`character ${id} did not load at a start: ${failure.code}: ${failure.detail ?? ''}; next ${launched || 'none'}`);
      if (launched === '') openMainAt('/character');
      else if (launched !== id) saysStandIn(id);
      return launched;
    },
    renderable: (id) => !hostLink.hidden && config.characters.find((c) => c.id === id)?.renderEnabled !== false,
    known: (id) => config.characters.some((c) => c.id === id),
    log: companionLog,
  }));
  hostLink.on((e) => {
    if (e.kind === 'character') sw.avatar(e.event);
    else if (e.kind === 'lost') sw.avatarLost();
  });
  return sw;
})();
const runTool: OpsContext['library']['runTool'] = (script, args, progress, signal) =>
  runAgentdTool(config.python, PYTHON_FLAGS, config.agentdDir, script, args, progress, signal, (e) => recordError(supportDir, e));
const dances = config.characterCatalog ? new Dances({
  config: { path: configPath },
  catalog: config.characterCatalog,
  runTool,
  limitBytes: () => danceCacheBytes(readObject()),
  playing: () => hostLink.livePlays.map((p) => p.id),
  onChange: async () => {
    if (mainCtx) await danceLibraryChanged(mainCtx).catch((e: unknown) => companionLog(`AVATAR queue not refreshed: ${errorText(e)}`));
    if (dancing) void tellDance();
  },
  log: (line) => companionLog(`AVATAR ${line}`),
}) : null;
/** `mmd_…` of the user's plays: a song of the library, made for `character` when it is not. */
const danceFolder = (character: string, id: string, signal: AbortSignal) => {
  if (dances === null) throw new BridgeFailure('failed', i18n.t('appMain:character.noLibrary'));
  return dances.folder(hostLink.dressed(character), id, signal);
};
const danceNotice = async (text: 'danceMaking' | 'danceNotMade', id: string): Promise<void> => {
  const { entries } = await dances!.list() as { entries: { id: string; title: string }[] };
  desktop?.notice(i18n.t(`appMain:character.${text}`, { name: entries.find((e) => e.id === id)?.title ?? id }), text === 'danceMaking');
};
/** The dance she plays on the desktop, for the player's strip and the lyrics; `musicS` is the second its music started from, which a later change
 *  of the song leaves as it is. */
let dancing: { playId: string; id: string; musicS?: Promise<number> } | null = null;
let danceReads = 0;
const tellDance = async (): Promise<void> => {
  const now = dancing, read = ++danceReads;
  if (now === null) {
    const counted = mainCtx && countedIn(mainCtx);
    if (!counted) return overlays.dance?.plays(null);
    const { title } = await dances!.told(counted.id).catch(() => ({ title: counted.id }));
    if (read === danceReads) overlays.dance?.plays({ id: counted.id, title, previous: false, next: false, lyrics: null }, counted.at);
    return;
  }
  const told = dances!.told(now.id).catch(() => ({ title: now.id, musicS: 0, lyrics: null }));
  const from = await (now.musicS ??= told.then((t) => t.musicS)), { title, lyrics } = await told;
  if (read !== danceReads) return;
  overlays.dance?.plays({ id: now.id, title, ...playlistSides(mainCtx!), lyrics: lyrics && { ...lyrics, offsetS: from + lyrics.offsetS } });
};
hostLink.on((e) => {
  if (e.kind === 'hello') void dances?.resume();
  if (e.kind !== 'actionProgress') return;
  const now = e.progress !== null && isDance(e.progress.id) ? e.progress : null;
  if (now?.playId === dancing?.playId) return;
  if (now) endLiveFollows('stream_ended');
  dancing = now && { playId: now.playId, id: now.id };
  return tellDance();
});
// Only a queue's dance is answered so: the one who asked for a single one hears why.
hostLink.on((e) => {
  if (e.kind === 'message' && e.message.type === 'action_played' && e.message.reason === 'dance_not_made') void danceNotice('danceNotMade', e.message.id);
});
const characterName = (id: string) => (config.characters.find((c) => c.id === id) ?? roster.of(id))?.name ?? id;
const titleOverlay = new TitleOverlay({
  url: `${ORIGIN}/stack.html#/title`,
  makeWindow: () => {
    const win = overlayWindow('title');
    reloadOnceGone(win, `${ORIGIN}/stack.html#/title`, (line) => companionLog(`title window ${line}`));
    return win;
  },
  toDip,
  screen: () => titleScreen(placer.currentScreen(), space.screens()),
  names: (id) => {
    const c = roster.of(id);
    return { name: characterName(id), en: c && 'en' in c ? c.en : '' };
  },
  enabled: () => !stopping && !hostLink.hidden && !appHidden() && peekObject().switch_title !== false,
  log: companionLog,
});
/** agentd says more of the characters than the catalog's rows, and which of them do not load. */
function rosterRead(): void {
  config.characters = catalogCharacters.flatMap((c) => {
    const said = roster.of(c.id);
    if (said === undefined) return [c];
    return 'unreadable' in said ? [] : [{ ...c, name: said.name, gender: said.gender ?? undefined, renderEnabled: drawn(said, shellPlatform()) }];
  });
  if (!switcher.busy) runtime.set(genderOf(switcher.current ?? launched));
  desktop?.pushState();
  void looks.readGarments();
}
/** Her pronoun, in the shell's text and the pages'. */
const genderOf = (id: string | null) => {
  const gender = config.characters.find((c) => c.id === id)?.gender;
  setCharacterGender(gender);
  return { gender: gender ?? null };
};
runtime.set(genderOf(launched || null));
avatarChanged();
switcher.onUserSwitch = (id) => void titleOverlay.open(id);
switcher.onChange = (view) => {
  reports.agentdCharacter(view.agentd);
  forwarding.agentdCharacter(view.agentd);
  avatarChanged();
  runtime.set({ character: view, ...(!view.switching && genderOf(view.current)) });
  titleOverlay.view(view);
  desktop?.pushState();
  menus.refreshIcon();
};
const store = new AgentStore(runtimePath, undefined, companionLog, (connection) => {
  runtime.set({ connection });
  // Also after a gap, which only the start of a connection has.
  if (connection === 'connected') downloads.readVoice((path) => agentdClient.json('GET', path)).catch((e: unknown) => companionLog(`voice downloads not read: ${errorText(e)}`));
});
store.subscribe((e) => {
  if (e.event === 'speech_failed') return desktop?.source.speechFailed(e.data);
  if (e.event === 'voice_download') return downloads.voice(e.data);
  if (e.event === 'visitor') return overlays.visitor?.come((parseJson(e.data) as { who: number }).who);
  if (e.event === 'voice_state') applyVoiceState(parseJson(e.data));
});
function applyVoiceState(wire: unknown): void {
  const tts = ttsView(wire);
  if (!tts) return;
  runtime.set({ tts });
  desktop?.source.setVoiceState(wire);
}
/** agentd's `connections` diagnostics; null when it does not answer. */
async function readConnections(): Promise<unknown> {
  try {
    const reply = await agentdClient.text('GET', '/diag/state?block=connections');
    return reply.status === 200 ? JSON.parse(reply.body) : null;
  } catch (e) {
    companionLog(`voice state: /diag/state failed: ${errorText(e)}`);
    slip(e);
    return null;
  }
}
/** agentd sends voice_state only on a change: the voice it starts with is read once per run, unless a change came first. */
async function seedTts(run: ChildState): Promise<void> {
  const body = await readConnections();
  if (agentdState !== run || runtime.snapshot().tts.state !== 'unknown') return;
  applyVoiceState(asObject(asObject(body)?.connections)?.tts);
}
store.subscribe((e) => { if (e.event === 'components_changed') installs.ended(e.data); });
store.subscribe((e) => void handleNudge(e, hostLink, helper, { helperY: traits().helperY, mainHeight: () => screen.getPrimaryDisplay().bounds.height },
  companionLog));
store.subscribe(annotations.receive);
store.subscribe((e) => handleSettingsChanged(e, settingsKeysChanged));
function settingsKeysChanged(keys: string[]): void {
  const switched = keys.some((key) => key.startsWith('plugins.'));
  if (switched) supervisor.takeSwitches(asObject(peekObject().plugins));
  settingsChanges.changed(keys);
  if (keys.includes('reply_language') || keys.includes('ui_language')) pushToTalk?.refreshLocale();
  if (switched) {
    // The two whose plug-in needs no restart of agentd.
    restartServices('plug-in switch', 'changed', ['motion', 'mocap']);
    if (collaborating && !pluginsNow().screen_live) void collaborate('stop');
    syncPlugins();
    if (hotkeysReading !== null) syncHotkeys();
  }
  if (keys.includes('voice_provider')) {
    voiceTaken();
    restartServices('voice engine', 'changed', SERVICE_IDS.filter(isVoice));
  }
  if (['plugins.card_game', 'voice_provider'].some((key) => keys.includes(key)) && agentdState.kind === 'running') downloadNeeded();
  if (keys.includes('render_camera_auto_closeup')) camera.closeup.end();
  if (keys.includes('framing')) overlays.photo?.posesChanged(); // half of her takes fewer poses
  if (keys.includes('switch_title') && peekObject().switch_title === false) titleOverlay.stop();
  if (keys.includes('desktop_visitor')) overlays.visitor?.changed();
  if (keys.includes('plugins.water_play')) overlays.water?.changed();
  if (keys.includes('plugins.garment_pull')) hostLink.touchSettingsChanged();
  if (keys.includes('dance_volume')) {
    preview?.setVolume(danceVolume());
  }
  if (keys.includes('dance_volume') || keys.includes('desktop_dance_bar')) overlays.dance?.settingChanged();
  if (keys.includes('dance_cache_gb')) void dances?.trim().catch((e: unknown) => companionLog(`AVATAR dance cache not trimmed: ${errorText(e)}`));
}
const sharedBlacklist = readsUser || process.argv.includes('--control')
  ? new BlacklistFile(blacklistPath)
  : null;
let axWatch: AxWatchMux | null = null;
let workspaceWatch: WorkspaceWatch | null = null;
const helper = new HelperSupervisor({
  executable: helperExecutable(APP_DIR, undefined, CONTENTS), supportDir, agentdStateDir: config.agentdStateDir, clientVersion: app.getVersion(),
  ownPids: () => ownPids(),
  onStatus: (state) => {
    helperState = state;
    runtimeChanged();
    const running = state.kind === 'running';
    if (running) void screenKeys.read();
    axWatch?.helper(running);
    pushToTalk?.helper(running);
    collaboration.refresh();
    attention?.helper(running);
    watchers?.helper(running);
    recorders?.helper(running);
    context?.helper(running);
    live?.helper(running);
    control?.helper(running);
  },
  onEvent: (e) => {
    watchers?.event(e.event, e.data);
    // The point belongs only to local desktop hit testing.
    if (e.event === 'input.activity' && e.data.kind === 'mouse_down') {
      delete e.data.x;
      delete e.data.y;
    }
    // Electron can tell of a display before the helper's own list has it.
    if (e.event === 'workspace.changed' && e.data.reason === 'screens') void screenKeys.read();
    workspaceWatch?.event(e.event, e.data);
    axWatch?.event(e.event, e.data);
    pushToTalk?.event(e.event, e.data);
    attention?.event(e.event, e.data);
    frames?.event(e.event, e.data);
    recorders?.event(e.event, e.data);
    live?.event(e.event, e.data);
    overlays.annotation?.event(e.event, e.data);
    helperDisplays?.event(e.event, e.data);
    control?.event(e.event, e.data);
  },
});
/** The app's own processes: none of their windows is the user's. */
const ownPids = (): number[] => [process.pid, helper.pid, renderer.pid, ...tableGuests.pids()].filter((pid) => pid !== undefined);
const screenKeys = new DisplayKeys((op) => helper.request(op), (line) => appendLog(supportDir, 'placement', line),
  savedDisplayKeys(supportDir));
const placer: AvatarPlacer = new AvatarPlacer({
  link: hostLink, supportDir, space: c3Space(screen, screenKeys),
  stayInPlace: () => stayInPlace(peekObject()),
  // The system's idle time before a sample arrives or with input sensing off.
  keyIdle: () => attention?.lastSample?.input?.idles.key ?? powerMonitor.getSystemIdleTime(),
  // Electron has no occlusion state: a covered main window still counts as shown.
  mainWindow: () => {
    const win = mainWindow.window;
    return win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() ? space.fromDip(win.getBounds()) : null;
  },
  keepClearSources: () => [...collaborationAreas(), ...watchers?.keepClear((r) => space.rectFromC3(r)) ?? []],
  unitAt,
  groundChanged: (ground) => runtime.set({ ground }),
  log: hostlinkLog,
});
axWatch = readsUser ? new AxWatchMux(helper) : null;
workspaceWatch = readsUser || windowsOf !== null ? new WorkspaceWatch(helper) : null;
const processHistory = new ProcessHistory();

function savedVoiceHotkey(): string {
  const key = readObject().voice_hotkey;
  return typeof key === 'string' ? key : current({}, null, shellPlatform()).values.voice_hotkey as string;
}
/** The system refused a saved name of hot key `key`: config.json goes back to `kept`, the one still held. */
function hotkeyRefused(key: string, kept: string | null): void {
  if (kept !== null) {
    try {
      saveSettings(configPath, { [key]: kept });
    } catch (e) {
      companionLog(`HOTKEY kept ${key} not saved: ${errorText(e)}`);
    }
  }
  settingsChanges.changed([key]);
}
const pushToTalk = !process.argv.includes('--no-push-to-talk') ? new PushToTalk(savedVoiceHotkey(), {
  helper,
  platform: shellPlatform(),
  senseVoice: usesSenseVoice(process.getSystemVersion()),
  sharedVoice: () => collaboration.press(),
  chatOn: () => pluginsNow().light_ai,
  onDockEnd: () => desktop?.endDockTalk(),
  agentd: agentdClient.text.bind(agentdClient),
  stopSpeech: (generation) => { hostLink.stopSpeech(generation); },
  onHint: (hint) => {
    desktop?.source.setVoiceHint(hint);
    downloads.speech(hint);
    menus.refreshIcon();
  },
  onRecording: () => {
    menus.refreshIcon();
    collaboration.refresh();
  },
  escape: {
    hold: (pressed) => {
      if (!globalShortcut.register('Escape', pressed)) companionLog('VOICE escape_failed');
    },
    release: () => globalShortcut.unregister('Escape'),
  },
  locale: () => replyLocale(agentdClient.json.bind(agentdClient), i18n.language as UiLanguage),
  micDevice: () => settingsNow().mic_device as string,
  frontWindow: (): Promise<LookWindow | null> => voiceFrontWindow(pluginsNow().screen_reading,
    attention?.reading ?? false, attention?.lastSample ?? null, ownPids(),
    async () => attention?.frontNow() ?? null),
  now: Date.now,
  after,
  log: companionLog,
  notify: (title, body) => new Notification({ title, body }).show(),
  refused: (kept) => { hotkeyRefused('voice_hotkey', kept); },
  savedHotkey: savedVoiceHotkey,
}) : null;
let collaborating = false;
const attention = workspaceWatch && axWatch && sharedBlacklist ? shellAttention({
  helper, workspace: workspaceWatch, axWatch,
  blacklist: sharedBlacklist, agentd: agentdClient,
  settings: peekObject, plan, media: attentionMediaNeeded, hidden: () => hostLink.hidden,
  ownPids,
  userSpeaking: () => pushToTalk?.speaking ?? null,
  log: companionLog,
  // The renderer's only pause for lock and sleep.
  onSystemPaused: (paused) => {
    context?.systemPaused(paused);
    if (paused) endLiveFollows();
    hostLink.setSystemPaused(paused);
    tableGuests.setSystemPaused(paused);
    collaboration.refresh();
    desktop?.pushState();
  },
  onSample: (s, freshWorkspace) => {
    watchers?.sampled(s, freshWorkspace);
    recorders?.sampled(s);
    context?.update(s, freshWorkspace);
    overlays.visitor?.changed();
    live?.sampled(s);
    collaboration.refresh();
  },
  onIntake: (on) => {
    recorders?.intake(on);
    context?.intake(on);
    if (!on) endLiveFollows();
  },
  helperY: traits().helperY,
  ownCaptureRecent: (): boolean => (context?.ownCaptureRecent() ?? false) || (live?.ownCaptureRecent() ?? false) || mocap.captureRecent(),
}) : null;
function attentionMediaNeeded(): boolean {
  return collaborating || plan().has('attention') || rendererState.kind === 'running' || watchers?.captureHidden === true;
}

function syncAttentionDemand(): void {
  const recovering = hideReason === 'capture';
  // Collaboration and live mocap need the lock and focus signals even during renderer startup, the downloads' window whether an app is
  // full-screen. It never puts a window in a beat.
  const needed = mocap.active || downloadsListed || attentionMediaNeeded() || recovering || plan().has('context');
  attention?.agentd(agentdState.kind === 'running' && needed);
}

/** `POST /behavior/window_scene`: a reply later than SCENE.answer no longer counts, so the post gives up within it. */
const sceneClient = new AgentdClient(agentdClient.runtimePath, 0.75);
/** This process to agentd, whose scene seq starts over with it. */
const sceneSession = randomUUID();
const watchers = workspaceWatch ? shellWatchers({
  helper: windowsOf === null ? helper : windowsOnlyOf(helper, windowsOf), workspace: workspaceWatch, link: hostLink, saved: peekObject,
  cursor: c3Pointer, inputTime: nativeAddon.inputTime,
  mainHeight: () => screen.getPrimaryDisplay().bounds.height,
  unitAt: (p) => unitAt(space.pointFromC3(p)),
  ownPids,
  attention: () => attention,
  // Not posted before agentd runs: the scene heartbeat sends the latest one then.
  windowScene: async (seq, scene) => agentdState.kind === 'running'
    ? agentdPost(sceneClient)('/behavior/window_scene', { session: sceneSession, seq, scene }) : { status: 0, body: null },
  collaborating: () => collaborating, setHidden: (hidden, reason) => { setAvatarHidden(hidden, reason); },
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
  settings: peekObject, attention: () => attention, refreshAttention: () => attention?.refresh(),
  ownPids,
  log: companionLog,
  onLook: lookReceipt(() => desktop),
}) : null;
store.subscribe((e) => context?.feed(e));
const companion = sharedBlacklist && attention && context ? new CompanionWatch({
  helper, blacklist: () => sharedBlacklist.rules(), ownPids, alive: processAlive,
  front: () => attention.lastSample?.front ?? null,
  reader: context.windows, images: nativeImage, indicatorRead: () => attention.indicatorRead,
  // Not `attention.user.paused`, which a card game sets too: she watches on while they play.
  paused: () => hostLink.hidden || observation.state.quiet,
  agentd: (method, path, body) => agentdClient.json(method, path, body).catch(() => ({ status: 0, body: null })),
  now: Date.now, after,
  changed: () => desktop?.pushState(),
}) : null;
store.subscribe((e) => companion?.receive(e));
/** The user hid the whole app, its panels too. */
const appHidden = () => shellPlatform() === 'mac' && app.isHidden();
const collaboration: CollaborationPanel = new CollaborationPanel({
  preload: PRELOAD, addon: macAddon,
  client: { json: (method, path, body) => agentdClient.json(method, path, live?.withActivity(body) ?? body) },
  pages: request => servePages(request),
  verifyFocus: () => focusClear(helper),
  avoid: () => {
    const sample = placer.anchorSample(), body = sample.visual ?? sample.body;
    return [...(body ? [body] : []), ...desktop?.visibleCards() ?? []].map(toDip);
  },
  log: message => companionLog('LIVE panel ' + message),
  dictation: pushToTalk ? { recorder: pushToTalk.recorder,
    locale: () => replyLocale(agentdClient.json.bind(agentdClient), i18n.language as UiLanguage) } : undefined,
  press: pushToTalk?.button.bind(pushToTalk),
  listensOn: () => settingsNow().live_open_mic === true,
  echoCancel: () => !settingsNow().sound_output_device,
  // A call counts as a meeting only after minutes: until then the other program's microphone tells.
  mayListen: (since = 0) => attention!.checkedAt >= since && pushToTalk!.voice !== 'off' && !appHidden() && !attention!.systemPaused && !attention!.othersRecord && !['meeting', 'sharing'].includes(attention!.user.doing),
  check: () => attention!.check(),
  // The saved scope, not the ended session's.
  restart: panel => collaborate('start', panel),
  settings: need => {
    if (need === 'computer_use') return openMainAt('/features?item=plugins.computer_use&focus=set-plugins.computer_use');
    // It logs why when none opens.
    void openSettings(mainCtx!, need === 'accessibility' ? need : 'inputMonitoring').catch(() => {});
  },
  withdraw: (cause, id) => live?.withdraw(cause, id),
});

function collaborationAreas(): KeepClearRect[] {
  if (!collaborating || hostLink.hidden) return [];
  const panel = collaboration.card();
  const areas: KeepClearRect[] = panel ? [{ kind: 'dialog', frame: space.fromDip(panel) }] : [];
  for (const frame of overlays.annotation?.occupied() ?? []) areas.push({ kind: 'control', frame });
  return areas;
}
const LIVE_CONSENT = { key: 'live_consent_displays', claude: 'live_consent_claude', claude_key: 'live_consent_claude_key', chatgpt: 'live_consent_chatgpt', chat: 'live_consent_chat' };
const collaborate = collaborationEntry({
  client: agentdClient,
  starting: (scope, panel) => live?.starting(scope, panel),
  enabled: () => !!live && pluginsNow().screen_live,
  paused: () => hostLink.hidden,
  focus: () => collaboration.focus(),
  permissions: () => helper.request('permissions.status', { kinds: ['screenRecording', 'accessibility'] }),
  scope: () => settingsNow().live_scope as Scope,
  consented: payer => seenIn(configPath).includes(LIVE_CONSENT[payer]),
  notice: async (scope, payer) => {
    const copy = i18n.t('appMain:liveEntry', { returnObjects: true });
    const button = await messageBox({ type: 'info', message: copy[scope], detail: payer === 'key' || payer === 'claude_key' ? copy.cost : payer === 'chat' ? copy.costChat
      : i18n.t('appMain:liveEntry.costPlan', payer === 'claude' ? { company: 'Anthropic', account: 'Claude' } : { company: 'OpenAI', account: 'ChatGPT' }),
      buttons: [copy.start, i18n.t('appMain:dialog.cancel')], defaultId: 0, cancelId: 1 });
    return button === 0;
  },
  consent: payer => { markSeen(configPath, LIVE_CONSENT[payer]); },
  inform: issue => {
    const copy = i18n.t('appMain:liveEntry', { returnObjects: true });
    void messageBox({ type: 'info', message: copy[issue], buttons: [i18n.t('appMain:dialog.ok')], defaultId: 0, cancelId: 0 });
  },
});
const media = new ScreenReader(PRELOAD);
const helperDisplays = traits().helperSharesDisplays ? new HelperDisplays({
  page: media, helper,
  screens: () => screen.getAllDisplays().map(d => ({ id: d.id, bounds: captureBounds(screen, d.bounds), points: Math.max(d.bounds.width, d.bounds.height) })),
  log: companionLog,
}) : null;
const leftOut = () => (traits().rendererExcludesCapture ? captureMode(readObject(), shellPlatform()) : 'never');
let gameDriven = false;
const leftOutAlways = () => gameDriven || leftOut() === 'always';
protectOverlays(leftOutAlways);
const captures = traits().rendererExcludesCapture ? new CaptureExclusion(hostLink, leftOut, () => { void renderer.restart(); }) : null;
const avatarExcluded = () => captures?.excluded ?? false;
/** MaaEnd does Endfield's dailies from pictures of the whole screen and with the user's pointer: neither may meet her or a panel. */
function takeDailies(presence: { dailies?: { game: string }[] }): void {
  // The feed's replay empties the older ones.
  if (!presence.dailies) return;
  const on = presence.dailies.some((run) => run.game === 'endfield');
  if (on === gameDriven) return;
  gameDriven = hostLink.gameDriven = on;
  captures?.gameDriven(on);
  protectOverlays(leftOutAlways);
  menus.refreshIcon();
  desktop?.syncClock();
  companionLog(`GAME_DRIVEN ${on ? 'on' : 'off'}`);
}
function readDailies(): void {
  void agentdClient.json('GET', '/desktop/presence').then((reply) => { if (reply.status === 200) takeDailies(reply.body!); },
    (e: unknown) => companionLog(`dailies not read: ${errorText(e)}`));
}
store.subscribe((e) => { if (e.event === 'presence') takeDailies(JSON.parse(e.data)); }, readDailies);
const frames: FrameHub | null = sharedBlacklist && new FrameHub({
  reader: helperDisplays ?? media, displays: helperDisplays ? () => helperDisplays.displays() : displays, screens: displays, cursorScreen, helper,
  blacklist: () => sharedBlacklist.userEntries(),
  drawing: () => overlays.annotation?.drawingWindow ?? null,
  panelBounds: () => collaboration.bounds(), panelWindow: () => collaboration.windowId(),
  avatar: () => {
    const pid = renderer.pid, windowId = hostLink.avatarWindowNumber;
    if (!pid || !windowId) return null;
    const box = avatarFigure();
    if (!box) return null;
    return { pid, windowId, bounds: { x: box.x, y: traits().helperY(box.y, box.h, screen.getPrimaryDisplay().bounds.height), width: box.w, height: box.h } };
  },
  uncaptured: (ids, shown) => helperDisplays ? helperDisplays.uncaptured(ids, shown) : avatarExcluded() ? ids.filter(id => id === hostLink.avatarWindowNumber) : [],
  avatarExcluded, sharing: on => { captures?.share(on); tableGuests.share(on); },
  ownPids,
  paused: () => !attention?.reading || hostLink.hidden, hidden: () => hostLink.hidden, front: () => attention?.lastSample ?? null,
  panelFocused: () => collaboration.holdingFocus(),
});
const mocap = new MocapLive({ frames, link: hostLink, enabled: () => pluginsNow().motion_capture, changed: syncAttentionDemand });
const live = sharedBlacklist && attention ? new LiveStream({
  helper, agentd: agentdClient, frames: frames ?? undefined,
  pointer: () => captureBounds(screen, { ...screen.getCursorScreenPoint(), width: 1, height: 1 }),
  measurePage: (at, surface) => measurePage(at, surface,
    () => nativeImage.createFromBuffer(Buffer.from(surface.picture.data, 'base64'))),
  panel: (id, scope, standby) => {
    collaborating = id !== null;
    syncAttentionDemand();
    collaboration.show(hostLink.hidden ? null : id, scope, standby && !hostLink.hidden);
  },
  changed: status => {
    collaboration.state(status);
    hostLink.actingThrough = status.phase === 'acting';
    overlays.annotation?.prepareAction(status.phase === 'acting' && status.receiving && !hostLink.hidden);
    desktop?.pushState();
  },
  notice: (code, request) => collaboration.notice(code, request),
  doing: doing => collaboration.doing(doing),
  panelFocused: () => collaboration.holdingFocus(),
  feed: (onEvent, onReload) => store.subscribe(onEvent, onReload),
  enabled: () => pluginsNow().screen_live,
  blacklist: () => sharedBlacklist.userEntries(),
  ownPids,
  paused: () => hostLink.hidden,
  now: Date.now,
  log: companionLog,
}) : null;
/** The computer control host over the helper (src/main/control/shell.ts), for agentd's desktop tools, whatever the plug-ins:
 *  it refuses reading while screen_reading and computer_use are off in config.json and acting while computer_use is off; none
 *  with `--no-attention` unless `--control` is given (sharedBlacklist). */
const control = sharedBlacklist ? shellControl({
  helper, blacklist: sharedBlacklist, supportDir, configPath,
  saved: readConfig,
  sharedCrop: target => frames?.control(target) ?? Promise.resolve(null),
  ownPids,
  panelFocused: () => collaboration.holdingFocus(),
  aside: (run, input) => live?.aside(run, input),
  scrolled: id => overlays.annotation?.scrolled(id),
  input: phase => {
    collaboration.pressing(phase === 'sending');
    live?.controlInput(phase);
    if (phase === 'sent' || phase === 'refused') {
      overlays.setClicksAgain();
      desktop?.setClicksAgain();
    }
  },
  log: companionLog,
  onState: () => desktop?.pushState(),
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
/** Held so the tray icon is not garbage collected. */
let tray: Tray | null = null;
/** null when web/dist is missing: the main window then shows `webMissingPage`. */
let serve: UiServe | null = null;
let ops: ReadonlyMap<string, Handler<PageSession>> = new Map();
let mainCtx: OpsContext | null = null;
/** 屏幕识读, 显示 / 隐藏角色 and 读取选中文字; registered once the app is ready and re-synced when `plan()` changes. */
let hotkeys: ShellHotkeys | null = null;
/** null until the keys were first registered. */
let hotkeysReading: 'off' | 'unanswered' | 'on' | null = null;
/** `settings.onChange`: config.json keys something other than a settings page changed. */
const settingsChanges = new SettingsChanges();
settingsChanges.subscribe(() => {
  recorders?.settingsChanged();
  attention?.refresh();
  context?.settingsChanged();
  collaboration.refresh();
  desktop?.pushState();
  protectOverlays(leftOutAlways);
  errorReports.follow();
});
async function servePages(request: Request): Promise<Response> {
  const dev = DEV_WEB === null ? null : await devWebResponse(DEV_WEB, request, (url, init) => net.fetch(url, init), log,
    (html) => serve?.mark(html) ?? html);
  if (dev) return dev;
  return serve ? serve(request.url) : new Response(null, { status: 404 });
}
const hotkeyRecorder = new HotkeyRecorder({ helper, platform: shellPlatform(), pause: (on) => pushToTalk?.pause(on) });
let hideReason: string | null = null;
const webGuard: WebGuardPorts = {
  origin: ORIGIN,
  openExternal: (url) => { shell.openExternal(url).catch((e) => companionLog(`a link did not open: ${errorText(e)}`)); },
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
  gifts: () => {
    const file = join(gameUiDir() ?? '', GIFTS_FILE);
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { gifts: Gift[] }).gifts : [];
  },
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
const isPanel = (contents: WebContents) => contents !== mainWindow.window?.webContents && contents !== guide.window?.webContents;
const applyAppearanceNow = () => {
  applyAppearance(appearanceNow(), shellPlatform(), { theme: nativeTheme, window: mainWindow.window, panels: webContents.getAllWebContents().filter(isPanel) });
  mainWindow.fit();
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

/** What the main window and the guide's take alike. */
const pageWindow = {
  ground: () => mainWindowGround(shellPlatform(), appearanceNow().glass), pagePreferences,
  unregister: (id: number) => { pages.delete(id); }, activate: supportDir === DEFAULT_SUPPORT_DIR, guard: webGuard, companionLog,
};
const mainWindow = shellMainWindow({
  keys: () => windowHotkeys(peekObject(), shellPlatform()),
  ...pageWindow, appearance: applyAppearanceNow, zoom: () => appearanceNow().zoom,
  missingPage: () => (serve ? null : webMissingPage()),
  register: (contents, page) => pages.set(contents.id, { surface: 'main', page }),
  ending: endLiveFollows, closes: () => mocap.active, closed: () => installs.told(),
});
const openMainAt = mainWindow.open;

const trayImages = new Map<string, NativeImage>();
/** The picture `file` of menus/icon.ts, white on a dark Windows task bar. */
function trayIcon(file: string): NativeImage {
  const white = traits().themedTrayIcon && nativeTheme.shouldUseDarkColorsForSystemIntegratedUI, key = `${white} ${file}`;
  let image = trayImages.get(key);
  if (!image) {
    image = nativeImage.createFromBuffer(readFileSync(join(import.meta.dirname, '../tray', file)), { scaleFactor: 2 });
    if (white) {
      const { width, height } = image.getSize(), pixels = image.toBitmap({ scaleFactor: 2 });
      image = nativeImage.createFromBitmap(pixels.map((_, i) => pixels[i | 3]!) as Buffer, { width: width * 2, height: height * 2, scaleFactor: 2 });
    }
    if (!traits().themedTrayIcon) image.setTemplateImage(true);
    trayImages.set(key, image);
  }
  return image;
}

async function confirm(text: string): Promise<boolean> {
  const box = { type: 'question' as const, message: text, buttons: [i18n.t('appMain:dialog.cancel'), i18n.t('appMain:dialog.ok')], defaultId: 1, cancelId: 0 };
  const button = mainWindow.window?.isVisible() ? (await dialog.showMessageBox(mainWindow.window, box)).response : await messageBox(box);
  return button === 1;
}

async function pick(kind: PickKind, properties: ('openFile' | 'openDirectory')[], message: string, filters?: { name: string; extensions: string[] }[]) {
  // macOS shows the message, Windows only the title.
  const options = { properties, title: message, message, buttonLabel: i18n.t('appMain:picker.choose'), filters, defaultPath: await pickFolder(config.supportDir, kind) };
  // A sheet on a hidden main window never shows; a desktop card asks while the main window may be hidden.
  const parent = mainWindow.window?.isVisible() ? mainWindow.window : null;
  const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  if (result.canceled) return null;
  savePickFolder(config.supportDir, kind, result.filePaths);
  return result.filePaths[0] ?? null;
}

let stackRegistry: { shared: ReturnType<typeof registry>; switchTo: Handler<PageSession> } | undefined;
/** Only the console offers direct character selection. Other overlays share the remaining handlers. */
function stackOps() {
  if (!stackRegistry) {
    const shared = registry(opsContext('stack'));
    const switchTo = shared.get('character.switchTo')!;
    shared.delete('character.switchTo');
    stackRegistry = { shared, switchTo };
  }
  return stackRegistry;
}

/** The microphone inside an input box, of the chat page and of 快速输入. */
const dictationOps: [string, Handler<PageSession>][] = pushToTalk ? [['desktop.dictate', dictation<PageSession>(
  (phase, page) => pushToTalk.dictate(phase, pageContents.get(page) ?? null))]] : [];

function opsContext(surface: Surface): OpsContext {
  return {
    surface, routes, platform: shellPlatform(), glassSupported: glassOnSystem,
    config: { path: configPath, supportDir: config.supportDir, paths: composition?.paths, agentdStateDir: config.agentdStateDir },
    agentd: agentdClient, feedSource: store,
    diag: diagSource,
    components: () => composition?.inUse ?? null, installs,
    supervisor: {
      state: () => supervisor.state, pid: () => supervisor.pid, ...agentdRestart, avatar: () => rendererState,
      restartAvatar: restartAfterPackageChange, avatarPid: () => renderer.pid,
      whileStopped: (work) => supervisor.whileStopped(work), resetLocalData: () => supervisor.resetLocalData(),
    },
    services: {
      view: (id) => services.get(id)!.view, start: (id) => services.get(id)!.begin(), stop: (id) => services.get(id)!.end(),
      restart: (id) => services.get(id)!.begin('restart'),
      saved: async (id) => {
        restartServices('services save', id);
        if (isVoice(id) && await agentdClient.request('POST', '/settings/changed', { ui_language: uiLanguageNow() }).then((r) => r.status === 200, () => false)) {
          return voiceTaken();
        }
        agentdRestart.restartSoon([`svc_${id}`], surface === 'onboarding');
      },
    },
    avatar: hostLink, setAvatarHidden,
    lookThumbs,
    // agentd sends no voice_state when its voice engine restarts: each read asks it for the pids again.
    processHistory, voicePids: async () => (agentdState.kind === 'running' ? diagVoicePids(await readConnections()) : null),
    looks, switcher, dances,
    programDance: (playId) => programDances?.owns(playId) === true,
    danceLookChanged: () => { preview?.lookChanged(); desktopLook.changed(); },
    queueChanged: () => void tellDance(),
    notice: (text, receipt) => desktop?.notice(text, receipt),
    placement: placer,
    preview,
    mocapLive: mocap,
    helper,
    dropped: drops.dropped,
    library: {
      catalog: config.characterCatalog, get launched() { return launched; },
      hookCommand: configError !== null ? '' : hookCommand(config.python, config.agentdDir, supportDir,
        { port: config.agentdPort, stateDir: config.agentdStateDir }, shellPlatform(), PYTHON_FLAGS),
      runTool,
      unloadable: (id, pkg) => unloadable?.of(id, pkg) ?? null,
      roster,
      rosterChanged: () => {
        try {
          const fresh = readConfig();
          catalogCharacters = config.characters = fresh.characters;
          config.worn = fresh.worn;
          config.character = fresh.character;
          hostLink.rosterChanged(catalogCharacters);
          launched = childCharacter(config);
          avatarChanged();
          if (!switcher.busy) runtime.set(genderOf(switcher.current ?? launched));
          void roster.ask().then(rosterRead);
        } catch (e) {
          companionLog(`roster not refreshed: ${errorText(e)}`);
          slip(e);
        }
      },
    },
    confirm,
    shell, clipboard,
    dialog: {
      pickFile: (purpose) => ({
        runtime_executable: () => pick('program', ['openFile'], i18n.t('appMain:picker.runtime')),
        scope_file: () => pick('scope', ['openFile'], i18n.t('appMain:picker.scopeFile'), [{ name: i18n.t('appMain:picker.files'), extensions: SCOPE_FILE_TYPES }]),
        mocap_video: () => pick('video', ['openFile'], i18n.t('appMain:picker.mocapVideo'), [{ name: i18n.t('appMain:picker.video'), extensions: ['mp4', 'mov', 'webm', 'mkv', 'avi'] }]),
        voice_model: () => pick('model', ['openFile'], i18n.t('appMain:picker.voiceModel'), [{ name: i18n.t('appMain:picker.voiceModelType'), extensions: ['gguf'] }]),
        maa_program: () => pick('program', ['openFile'], i18n.t('appMain:picker.maaProgram')),
        // macOS's panel takes the package or its folder; Windows's takes files only, and plugin_folder asks for a folder.
        plugin_package: () => pick('plugin', filesOrFolderProperties(false).filter((p) => p !== 'multiSelections'), i18n.t('appMain:picker.plugin'),
          [fileFilter(i18n.t('appMain:picker.pluginType'), ['acplugin', 'zip'])]),
      })[purpose](),
      pickFolder: (purpose) => pick('workspace', ['openDirectory'], i18n.t(`appMain:picker.folders.${purpose}`)),
      saveFile: async (data, suggestedName) => {
        const options = { defaultPath: suggestedName };
        const result = mainWindow.window?.isVisible() ? await dialog.showSaveDialog(mainWindow.window, options) : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) return false;
        await saveAt(result.filePath, (temp) => writeFile(temp, data, { mode: 0o600 }));
        return true;
      },
    },
    app: { version: app.getVersion(), os: `${traits().osName} ${process.getSystemVersion()}`, buildGit: BUILD_GIT, build: BUILD, updateChannel: PACKED_UPDATE_CHANNEL },
    loginItem: {
      enabled: () => openAtLogin(app, configError === null && supportDir === DEFAULT_SUPPORT_DIR, windowsLauncher, explicitConfig),
      set: (on) => app.setLoginItemSettings(windowsLauncher ? { path: windowsLauncher, openAtLogin: on } : { openAtLogin: on }),
    },
    desktopShortcut: windowsLauncher && !explicitConfig ? (on) => windowsDesktopShortcut(windowsLauncher, companionLog, on) : undefined,
    uiLanguage: uiLanguageNow,
    saved: {
      fps: () => { hostLink.fpsSettingsChanged(); tableGuests.fpsSettingsChanged(); },
      hotkey: (key, name) => {
        if (key === 'voice_hotkey') pushToTalk?.hotkeySaved(name);
        hotkeys?.saved(key, name);
        if (key.startsWith('key_')) setAppMenu();
        desktop?.pushState();
      },
      appearance: applyAppearanceNow,
      language: applyLanguageNow,
      touch: () => { hostLink.touchSettingsChanged(); },
      soundOutput: () => { hostLink.soundOutputChanged(); collaboration.refresh(); },
      renderLive: (keys) => {
        sendRender(keys);
        tableGuests.renderLive(keys);
        captures?.saved();
        tableGuests.captureSettingsChanged();
      },
    },
    settingsChanges, settingsChanged: settingsKeysChanged,
    openOnboarding: () => guide.begin(),
    reports: { view: () => errorReports.view(), told: () => errorReports.told(), clear: () => { machineLog.clear(); errorReports.clear(); } },
    quit: () => app.quit(),
    ...(updatesOn && { updater }),
    endOnboarding: (completed) => guide.end(completed),
    openQuickInput: () => { desktop?.openQuickInput(); },
    openMain: openMainAt,
    unregisteredHotkeys: () => unregisteredHotkeys(hotkeys, pushToTalk?.failedHotkey ?? null),
    hotkeyRefusalCodes: (): Record<string, string> => (pushToTalk?.failedCode ? { voice_hotkey: pushToTalk.failedCode } : {}),
    recordHotkey: surface !== 'stack' ? (rule, page) => {
      if (rule === null) { hotkeyRecorder.cancel(); return Promise.resolve(null); }
      const sender = page && pageContents.get(page);
      const win = sender && !sender.isDestroyed() ? BrowserWindow.fromWebContents(sender) : null;
      return hotkeyRecorder.record(rule, win ?? mainWindow.window);
    } : null,
    runtime,
    look: context && (() => context.look(true)),
    lookTarget: context && (() => context.lookTarget()),
    watchWindows: companion && (() => companion.windows()),
    computerUse: control,
    grantGuide: overlays.grant,
    log,
  };
}

/** The names of the pages' own scripts, for error reports. */
function pageScripts(): Set<string> {
  const dir = join(packaged?.webRoot ?? WEB_DIST, 'assets');
  return new Set(existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.js')).map((name) => `assets/${name}`) : []);
}

function makeServe(): UiServe | null {
  try {
    const packagedPages = bootstrapError === null ? webRoot(RESOURCES, packaged) : null;
    const { root, art } = pagesRoot({ devWeb: DEV_WEB, webSrc: WEB_SRC, packaged: packagedPages, webDist: CONTENTS === null ? WEB_DIST : null,
      uiArt: UI_ART });
    if (root === null) {
      log(`no web UI: ${bootstrapError !== null ? 'the packaged launch failed' : 'the app has no web-ui component'}; showing the error page`);
      return null;
    }
    const catalog = config.characterCatalog;
    const gameUi = packagedPages === null ? GAME_UI : null;
    return uiServer(root, art, catalog === null ? null : (id, kind) => roster.art(id, kind), gameUi,
      (id, look) => lookThumbs.bytes(id, look), dances?.sources ?? null, avatarDir(config.supportDir));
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
  keys: () => windowHotkeys(peekObject(), shellPlatform()),
  ...pageWindow, configPath, appearance: applyGuideAppearance,
  served: () => serve !== null,
  workArea: () => screen.getPrimaryDisplay().workAreaSize,
  context: () => (configError === null ? opsContext('onboarding') : null),
  desktopState: watchDesktopState,
  register: (contents, page, guideOps) => pages.set(contents.id, { surface: 'onboarding', page, ops: guideOps }),
  openMain: openMainAt,
  greet: () => {
    if (!agentdRunning() || !hostLink.connected || hostLink.hidden) return;
    void agentdClient.text('POST', '/character/greeting', {}).then((r) => {
      if (r.status !== 200) log(`ONBOARDING no greeting: ${r.status} ${r.body}`);
    }, (e: unknown) => log(`ONBOARDING no greeting: ${errorText(e)}`));
  },
  log,
});

function desktopState(): Record<string, unknown> {
  const s = peekObject(), values = settingsNow(s), on = pluginsNow(s);
  const r = runtime.snapshot(), id = r.character.current ?? r.avatar.character;
  return {
    hidden: r.visibility.hidden, gpuLoad: r.avatar.gpu_load, tts: r.tts.state, character: id === null ? null : { id, name: characterName(id) },
    freeRoam: !stayInPlace(s),
    framing: s.framing !== 'bust' ? 'full' : values.bust_window ? 'window' : 'bust',
    quiet: observation.state.quiet, quietUntil: observation.state.quietUntil,
    showPresence: values.desktop_presence, showHoverHints: values.desktop_hover_hints, devMode: values.dev_mode,
    showMood: values.desktop_mood, showBubble: values.desktop_bubble, bubbleOpacity: values.desktop_bubble_opacity,
    fanStickers: values.fan_stickers,
    characters: config.characters.map((c) => ({ id: c.id, name: c.name })),
    recent: configStore.read(join(supportDir, 'state.json'))?.recent_characters ?? [], hotkeys: desktopHotkeys(s, shellPlatform()),
    pips: { voice: pushToTalk?.voice ?? 'off' },
    ...(live && { live: live.status() }),
    ...(companion && { watch: companion.shown() }),
    plugins: PLUGIN_IDS.filter((id) => on[id]),
    playing: play.id, poses: desktopPoses(camera.poses, s.framing === 'bust'), playback: reports.playback(), downloads: downloads.running,
    capture: hostLink.capabilities.includes('capture') === true, garments: looks.hasGarments,
    blur: blurs,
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

/** `atOnce`: gone without her effect, where the user counts on her being off the screen now. */
function setAvatarHidden(hidden: boolean, reason = 'user', atOnce = reason !== 'user'): void {
  const wasHidden = hostLink.hidden;
  hostLink.setVisible(!hidden, hidden || !wasHidden, hidden && !wasHidden && !atOnce);
  placer.syncVisibility();
  hideReason = reason;
  reports.visibility(hidden, reason);
  if (!['capture', 'capture_end'].includes(reason)) watchers?.userSetHidden();
  // Retire the preview before the renderer closes its transport. The page learns of the hide later.
  if (hidden) preview?.hide('character hidden');
  renderer.setEnabled(!hidden);
  if (hidden) {
    annotations.clear();
    dances?.hidden();
    titleOverlay.stop();
    overlays.dance?.stop();
    overlays.visitor?.changed();
    overlays.water?.changed();
    camera.closeup.end();
    // The service revokes sharing on hide. Drop the window immediately so an outstanding
    // draft_begin reply cannot open the microphone after the character disappears.
    collaborate.cancelStart();
    live?.starting(null);
    collaboration.show(null);
    cardTable?.hidden();
    endLiveFollows();
  }
  syncAttentionDemand();
  attention?.refresh();
  runtimeChanged();
}

const inbox = new Inbox(agentdClient, log);
inbox.onChange = () => desktop?.inboxChanged();
// agentd keeps the messages of 信箱 and 未读 over its own restarts and drops them at a new launch of the shell.
process.env.AGENTD_SHELL_LAUNCH = randomUUID();
const menus = shellMenus({
  configError: configError !== null,
  processes: () => processStatus(configError !== null, agentdState, rendererState, [rendererState, agentdState,
    ...[...services.values()].flatMap((s) => (s.supervised ? [s.state] : []))]),
  link: hostLink, switcher: {
    get busy() { return switcher.held || switcher.busy; },
  }, observation, pushToTalk, setHidden: (hidden) => { setAvatarHidden(hidden); },
  desktop: () => desktop, placer: () => placer, bust: () => readObject().framing === 'bust', saveSettings: saveRows,
  restartChildren: () => {
    agentdRestart.restart();
    void renderer.restart();
  },
  openMain: openMainAt, quit: () => app.quit(),
  notice: (id, title) => desktop?.source.addFailure(id, title),
  setIcon: (file) => tray?.setImage(trayIcon(file)),
});
const updatesOn = CONTENTS !== null && !explicitConfig && typeof AAC_UPDATE_REPO === 'string' && PACKED !== null;
/** A beta build without a saved channel saves its own, or a stable release from the beta feed would move the user to 稳定版. */
const preserveBetaChannel = (channel: UpdateChannel | null): void => {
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
  channel: () => settingsNow().update_channel as UpdateChannel,
  manager: (prerelease, options) => githubManager(AAC_UPDATE_REPO!, prerelease, options),
  preserveChannel: preserveBetaChannel,
  told: { read: () => updateTold(supportDir), write: (version) => saveUpdateTold(supportDir, version) },
  tell: async (version) => {
    const body = { id: UPDATE_MESSAGE, text: i18n.t('appMain:updater.found', { version }) };
    return (await agentdClient.request('POST', '/desktop/inbox/notice', body).catch(() => null))?.status === 200;
  },
  offer: (update) => { runtime.set({ update }); downloads.update(update); },
  ask: (message, detail, buttons) => messageBox({ type: 'info', message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1 }),
  quit: () => app.quit(),
  log: companionLog,
  failed: (e, stage) => recordError(supportDir, { component: 'shell', code: 'install_failed', message: 'update', detail: errorText(e), stage, fault: updateFault(e) }),
});
const readUsage = () => helper.request('system.usage', { pids: [process.pid] }).then((r) => (r.ok ? r.result : null));
const machineLog = new MachineLog({ supportDir, log: companionLog, active: () => renderer.pid !== undefined && !hostLink.hidden && settingsNow().send_error_reports === true, read: readUsage });
const errorReports = new Reports({
  supportDir, configPath, log: companionLog,
  url: typeof AAC_REPORTS === 'object' && configError === null && (AAC_REPORTS.anywhere || CONTENTS !== null && !explicitConfig) ? AAC_REPORTS.url : '',
  on: () => reportsOn(configPath),
  machine: async () => {
    // Only the complete info has the driver; a GPU process that never reports leaves the basic one.
    const info = await Promise.race([gpuReported.then(() => app.getGPUInfo('complete')), sleep(10_000).then(() => app.getGPUInfo('basic'))]) as { gpuDevice?: unknown };
    const windows = shellPlatform() === 'windows', usage = windows ? await readUsage() : null;
    return { os: osName(shellPlatform(), process.getSystemVersion()), machine: machineOf({ cpu: windows ? process.env.PROCESSOR_IDENTIFIER ?? '' : cpus()[0]?.model ?? '',
      memory: totalmem(), gpus: info.gpuDevice, cardMemory: usage?.gpu?.memory_total_bytes ?? null }) };
  },
  around: (line) => machineLog.around(line),
  words: { ...(typeof AAC_AGENTD_SOURCES === 'object' ? { files: new Set(AAC_AGENTD_SOURCES.files), types: new Set(AAC_AGENTD_SOURCES.types), routes: new Set(AAC_AGENTD_SOURCES.routes), models: new Set(AAC_AGENTD_SOURCES.models) }
    : { files: new Set<string>(), types: new Set<string>(), routes: new Set<string>(), models: new Set<string>() }), scripts: pageScripts(), errnos: new Set([...Object.keys(constants.errno), ...SQLITE_ERRORS]) },
  // No cookie, no redirect, and nothing in the headers that tells the user's language or system.
  post: async (url, body) => (await net.fetch(url, { method: 'POST', body, credentials: 'omit', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'AgenticComplex', 'Accept-Language': '*' }, signal: AbortSignal.timeout(30_000) })).status,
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
  failureNote.on('click', () => openMainAt('/character'));
  failureNote.show();
}

/** The pointer is within `grow` points of her. */
const hovered = (grow: number): boolean => avatarHovered({ ...placer.hoverSample(pointer(), grow), hidden: hostLink.hidden,
  clickThroughAll: hostLink.clickThroughAll, switching: hostLink.characterSwitching,
  buttonsDown: watchers?.buttonsDown ?? false, pointerOnHer: hostLink.pointerOnHer });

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
    configPath, blacklistPath, argv: process.argv,
    group: new PanelGroup(panelWindows),
    url: (route) => `${ORIGIN}/stack.html#${route}`,
    toDip, screens: displayCache(space, screen),
    cursorDip: () => screen.getCursorScreenPoint(),
    mouse: pointer,
    trayBounds: () => {
      const b = tray?.getBounds();
      return b && b.width > 0 && b.height > 0 ? space.fromDip(b) : null;
    },
    clickThroughAll: () => hostLink.clickThroughAll,
    appHidden, performing: () => hostLink.performing,
    register: (contents, page, panelOps) => pages.set(contents.id, { surface: 'stack', page, ops: panelOps }),
    unregister: (id) => pages.delete(id),
    baseOps: new Map([...stackOps().shared, ...dictationOps]), switchTo: stackOps().switchTo,
    request: agentdClient.text.bind(agentdClient),
    lookTarget: async () => {
      if (!context) throw new BridgeFailure('offline', i18n.t('appMain:app.lookUnavailable'));
      return context.lookTarget();
    },
    feed: store,
    mouseDowns: (listener) => presses((at) => listener(space.pointFromC3(at))),
    buttonsDown: () => watchers?.buttonsDown ?? false,
    notifier: new SystemNotifier({ supported: () => Notification.isSupported(), create: (c) => new Notification(c),
      notificationPath: (id) => desktop?.source.notificationPath(id) ?? null, openMain: openMainAt, recent: inbox,
      granted: async () => (await helperStatus({ helper, log }, ['notifications']))?.notifications === 'granted' }),
    sample: () => placer.anchorSample(),
    avatarHidden: () => hostLink.hidden,
    frontFullscreen: () => attention?.frontFullscreen ?? false,
    systemNotes: () => readObject().system_notifications !== false,
    covers: () => (watchers?.covers ?? []).map((b) => space.rectFromC3(b)),
    ...(blurAddon && { blur: (win, blur, holes) => blurAddon.setBlur(win.getNativeWindowHandle(), JSON.stringify(blur && { ...blur, holes, mask: glassMask() })) }),
    reserved: () => [...collaborationAreas().map(area => area.frame), ...overlays.downloads?.occupied() ?? []],
    bust: () => {
      const c = hostLink.lastPipeline?.render.camera;
      return c?.framing === 'bust' ? { face: (c.face as [number, number] | undefined) ?? null } : null;
    },
    hover: () => ({ present: hostLink.connected && !hostLink.hidden && placer.anchorSample().body !== null, within: hovered }),
    state: desktopState,
    actions: {
      ...interaction.actions,
      ...(pushToTalk && { talk: (phase: PressPhase, page: unknown) => pushToTalk.talk(phase, pageContents.get(page as PageSession) ?? null) }),
      collaborate,
      look: () => { void context?.look(); },
      setHidden: (hidden) => { setAvatarHidden(hidden); },
      resetPosition: menus.resetPosition,
      photo: () => { overlays.photo?.begin(); },
      water: () => { overlays.water?.toggle(); },
      adjustCamera: () => !hostLink.hidden && camera.camera.begin(),
      quit: () => app.quit(),
      stopPlay: () => {
        const onStage = play.id;
        if (!stopMaking(mainCtx!) || !onStage || !isDance(onStage)) play.stop((m) => hostLink.send(m) ?? false, hostLink.capabilities ?? []);
      },
      pose: (id: string | null) => camera.poses.set(id),
    },
    playSound: () => playAlert(() => shell.beep()),
    openMain: openMainAt,
    drop: (paths, opens) => drops.files(paths, opens),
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
  desktop.onWaiting = (n) => menus.waitingChanged(n);
  desktop.source.onVoiceDownload = () => void pushToTalk?.download();
  if (agentdState.kind === 'running') desktop.agentd(true);
}

ipcMain.on(BRIDGE_BOOT, (e) => {
  const entry = pages.get(e.sender.id);
  e.returnValue = entry ? boot(entry.surface, shellPlatform(), {
    avatar: configError === null, control: control !== null,
  }, i18n.language as UiLanguage, !!windowsLauncher && !explicitConfig) : null;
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
  pageCall = { op: String((message as { op?: unknown } | null)?.op), at: performance.now() };
  return handle(entry.surface, { mainFrame: frame === e.sender.mainFrame, origin: frame.origin }, message, entry.ops ?? ops, entry.page,
    (op, error, fault) => recordError(supportDir, opFailureRecord(op, error, shownCharacter(), fault)));
});

/** The Mac's app menu. Windows gets none, not
 *  Electron's default menu bar: its page keys are the main window's `pageShortcut`. */
function setAppMenu(): void {
  if (!traits().menuBarKeys) return Menu.setApplicationMenu(null);
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu({ openMain: openMainAt, quit: () => app.quit(), checkUpdates }, windowHotkeys(peekObject(), shellPlatform()))));
}

function danceHotkey(what: DanceHotkey): void {
  if (what === 'page') return openMainAt('/character?pane=mmd');
  void danceKey(mainCtx!, what).catch((e: unknown) => {
    companionLog(`DANCE hotkey=${what} failed: ${errorText(e)}`);
    desktop?.notice(e instanceof BridgeFailure ? e.detail ?? e.message : errorText(e));
  });
}

function syncHotkeys(): void {
  if (configError !== null || !readsUser) return;
  const reading = plan().has('reading') ? 'on' : pluginsNow().screen_reading ? 'unanswered' : 'off';
  if (hotkeysReading === reading) return;
  hotkeys?.stop();
  hotkeysReading = reading;
  hotkeys = shellHotkeys({
    shortcut: { register: (accelerator, pressed) => globalShortcut.register(accelerator, pressed),
      unregister: (accelerator) => globalShortcut.unregister(accelerator) },
    kept: hotkeyRefused, settings: readObject, context: reading === 'on' ? context : null,
    ...(reading === 'unanswered' && { unanswered: () => {
      const said = new Notification({ title: i18n.t('appMain:look.unanswered'), body: i18n.t('appMain:look.unansweredWhy') });
      said.on('click', () => openMainAt('/features'));
      said.show();
    } }),
    avatarHidden: () => hostLink.hidden, setHidden: setAvatarHidden,
    quickInput: () => desktop && ((first) => (first ? desktop!.openQuickInput(first) : desktop!.toggleQuickInput())),
    toggleClickThrough: () => {
      companionLog(`CLICK_THROUGH ${hostLink.toggleClickThrough() ? 'on' : 'off'}`);
      menus.refreshIcon();
      desktop?.syncClock();
    },
    commandRing: () => desktop,
    dance: danceHotkey,
    talk: () => (pushToTalk ? pushToTalk.tap() : companionLog('VOICE tap no_push_to_talk')),
    log: companionLog, notify: (title, body) => new Notification({ title, body }).show(),
  });
  hotkeys?.talk(agentdState.kind === 'running' && plan().has('pushToTalk') && pushToTalk !== null);
  hotkeys?.dance(pluginsNow().dance);
}

let childrenStopped = false;
let stopping = false;
/** The windows close before `stopping`. */
let quitting = false;
// The renderer (C3 quit first), then agentd; the platform helper last. A stop that fails holds up neither the others nor the quit.
app.on('will-quit', (e) => {
  if (childrenStopped) return;
  e.preventDefault();
  if (stopping) return;
  stopping = true;
  const stop = async (what: string, f: () => Promise<unknown> | undefined): Promise<void> => {
    try {
      await f();
    } catch (err) {
      companionLog(`quit: ${what} stop failed: ${errorText(err)}`);
      slip(err);
    }
  };
  void stop('error records', async () => flushErrors());
  void stop('memory record', async () => machineLog.save());
  hotkeyRecorder.cancel();
  for (const part of [updater, store, forwarding, diagStream, hotkeys, camera, overlays, titleOverlay, placer, watchers, recorders, context]) part?.stop();
  live?.agentd(false);
  endLiveFollows();
  media.dispose();
  const controlStopped = stop('computer control', () => control?.stop());
  looks.stop();
  stopCharacterTools();
  dances?.stop();
  const dropFiles = () => stop('import files', async () => dropImportFiles(supportDir));
  // Stop active CLI tools in parallel with child shutdown, then clear scan files once no tool holds them open.
  const toolsStopped = stop('tools', () => stopRunningTools());
  void (async () => {
    await Promise.all([stop('renderer', () => renderer.stop()), stop('table guests', () => tableGuests.stop())]);
    hostLink.stop();
    await stop('agentd', () => supervisor.stop());
    await toolsStopped;
    await dropFiles();
    await Promise.all([...services].map(([id, s]) => stop(`service ${id}`, () => s.stop())));
    await controlStopped;
    await stop('helper', () => helper.stop());
    await stop('saved files', savesDone);
    await stop('part errors', async () => childFaults.collect());
    await flushLogs();
    childrenStopped = true;
    app.quit();
  })();
});

void app.whenReady().then(async () => {
  dropOldPasted(supportDir);
  setInterval(() => dropOldPasted(supportDir), 24 * 3600_000);
  try {
    dropImportFiles(supportDir);
    for (const gone of ['motion.jsonl', 'motion.1.jsonl']) rmSync(join(supportDir, 'logs', gone), { force: true });
  } catch (e) {
    log(`old files not deleted: ${errorText(e)}`);
  }
  setNotificationId(app);
  // Before the helper starts, which reads whether this id's notifications are allowed.
  if (!explicitConfig && portableWindowsCopy(process.execPath, shellPlatform())) {
    await registerNotifications({ id: IDS.appId, name: app.getName(), icon: join(RESOURCES, 'AppIcon.png'), registry: regExe(), log });
  }
  if (!explicitConfig) void removeBrowserHost({ supportDir, home: homedir(), platform: shellPlatform(), registry: regExe, log: companionLog });
  if (shellPlatform() === 'mac') app.setActivationPolicy('accessory');
  // SIGTERM and SIGINT quit as the tray's 退出 does (`will-quit` stops the renderer, agentd and the helper), on every signal.
  // Electron installs its handlers once the app is ready; they quit once and then restore the default action, so a second
  // signal while the children stop would kill the main process and leave them running.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => app.quit());
  // The quit waits for every window to close; a panel it closed would come back with the next presence and hold it forever.
  app.once('before-quit', () => {
    quitting = true;
    desktop?.stop();
  });
  powerMonitor.on('lock-screen', () => attention?.setSystemLock(true));
  powerMonitor.on('unlock-screen', () => attention?.setSystemLock(false));
  powerMonitor.on('suspend', () => {
    attention?.setSystemSleep(true);
  });
  powerMonitor.on('resume', () => {
    machineLog.woke();
    attention?.setSystemSleep(false);
    void observation.load();
  });
  setAppMenu();
  runtimeChanged();
  if (configError === null) {
    for (const service of services.values()) service.start();
    supervisor.start();
    helper.start();
    placer.start();
    overlays.start({ live: () => live, helper, agentd: agentdClient, log: companionLog,
      acting: targets => collaboration.makeWay(targets), ownPids,
      dance: { enabled: () => !stopping && !hostLink.hidden, bar: () => readObject().desktop_dance_bar !== false, onHer: () => hovered(0), volume: danceVolume, setVolume: (volume) => {
        saveSettings(configPath, { dance_volume: volume });
        sendRender(['dance_volume']);
        settingsKeysChanged(['dance_volume']);
      } },
      visitor: { welcome: () => !quitting && !hostLink.hidden && !(attention?.frontFullscreen ?? false) && readObject().desktop_visitor !== false },
      water: { link: hostLink, outline: (at, grow) => placer.hoverSample(at, grow), welcome: () => !quitting && !hostLink.hidden && pluginsNow().water_play,
        tell: forwarding.onSpray },
      downloads: { quiet: () => quitting || appHidden() || (attention?.frontFullscreen ?? false) || guide.window !== null, close: () => downloads.close(), openMain: openMainAt,
        cancel: async (id) => {
          const path = id === DOWNLOAD_ID.breeze ? '/voice/models/cancel'
            : id === DOWNLOAD_ID.base ? '/voice/base/cancel'
              : id === DOWNLOAD_ID.speech ? '/recognizer/model/cancel' : null;
          const canceled = path === null ? await installs.cancel(componentOf(id)) : (await agentdClient.request('POST', path, {})).status === 200;
          if (!canceled) throw new BridgeFailure('failed', '');
        } },
      photo: { link: hostLink, captureDir: CAPTURE_DIR, folder: () => photoFolder(config.supportDir) ?? CAPTURE_DIR, log: companionLog,
        poses: { list: () => photoPoses(camera.poses, readObject().framing === 'bust'), current: () => camera.poses.current, set: (id) => camera.poses.set(id) },
        filter: () => ({ ...settingsNow(), ...hostLink.danceLook }).render_photo_filter as string,
        pickFolder: async () => {
          const folder = await pick('photo', ['openDirectory'], i18n.t('appMain:picker.folders.photo'));
          if (folder !== null && !savePhotoFolder(config.supportDir, folder)) throw new BridgeFailure('failed', i18n.t('appCommon:onboarding.notSaved'));
          return folder !== null;
        },
        captureSaved: (path) => {
          const saved = new Notification({ title: i18n.t('appMain:capture.saved'), body: basename(path) });
          saved.on('click', () => shell.showItemInFolder(path));
          saved.show();
        },
      } });
    const screensChanged = (layout = true) => {
      void screenKeys.read();
      if (layout) {
        live?.withdraw('display_layout_changed');
        endLiveFollows();
      }
      cardTable?.screensChanged();
      overlays.dance?.screensChanged();
      overlays.water?.screensChanged();
      mainWindow.fit();
    };
    screen.on('display-added', () => screensChanged());
    screen.on('display-removed', () => screensChanged());
    // A Dock or menu bar that shows or hides changes only the work area: the displays being shared stay as they were.
    screen.on('display-metrics-changed', (_e, display, changed) => {
      // Electron tells a change it has no name for, such as the HDR headroom's, with an empty list.
      if (!changed.length) return;
      log(`display ${display.id} metrics changed: ${changed.join(',')}`);
      screensChanged(changed.some(m => m !== 'workArea'));
    });
    await hostLink.start();
  }
  // Only her launch waits for the display keys, and only with a saved place for them to find again.
  void (async () => {
    if (placer.launchPlacement(childCharacter(config)) !== null && !(await screenKeys.ready(3000, space.screens().map((s) => space.rectToHelper(s.frame)), () => placer.placeAgain()))) {
      appendLog(supportDir, 'placement', 'PLACEMENT no display keys from the helper in 3 s: the launch takes no place per display');
    }
    if (configError === null) renderer.start(supervisor.coming);
  })();
  serve = makeServe();
  if (DEV_WEB !== null) log(`DEV_WEB pages from ${DEV_WEB}`);
  else if (process.argv.includes(DEV_WEB_FLAG)) log(`DEV_WEB ignored: ${CONTENTS !== null ? 'a packaged app' : 'not a loopback http origin'}`);
  protocol.handle(SCHEME, servePages);
  startDesktop();
  if (configError === null && serve && traits().grantPrompts) overlays.startGrant(helper, log);
  syncHotkeys();
  mainCtx = opsContext('main');
  ops = configError !== null ? unloadedRegistry(mainCtx) : new Map([...registry(mainCtx), ['desktop.onState', watchDesktopState], ...dictationOps,
    ['desktop.action', mainDesktopAction((op) => collaborate(op))]]);
  programDances = danceCommands({ link: hostLink, folder: danceFolder, post: (path, body) => agentdClient.request('POST', path, body), log: companionLog });
  store.subscribe(programDances.received);
  store.subscribe(looksCommands({ looks, link: hostLink, post: (path, body) => agentdClient.request('POST', path, body), log: companionLog }));
  store.subscribe(settingsCommands(mainCtx, { speaking: () => hostLink.speaking, post: (path, body) => agentdClient.request('POST', path, body), log: companionLog }));
  const table = cardTable = new CardTable({ link: hostLink, guests: tableGuests, overlay: () => overlays.cards,
    character: () => shownCharacter(),
    props: propsFile,
    needProps: () => openMainAt(`/features?item=use_${CARD_TABLE}`),
    endFollow: () => endLiveFollows('stream_ended'),
    fromC3: (b) => space.rectFromC3(b),
    post: (path, body) => agentdClient.request('POST', path, body), get: (path) => agentdClient.json('GET', path),
    log: companionLog, notify: (text) => desktop?.notice(text) });
  store.subscribe(table.feed);
  store.onReload(() => void table.reload());
  store.subscribe((e) => inbox.receive(e));
  tray = new Tray(trayIcon(iconFile('normal', 0, traits().themedTrayIcon)));
  tray.setToolTip(statusTitle(supportDir, DEFAULT_SUPPORT_DIR));
  // Windows has no title beside the icon; the tooltip (statusTitle) says 测试 there.
  if (shellPlatform() === 'mac' && configError === null && supportDir !== DEFAULT_SUPPORT_DIR) tray.setTitle(i18n.t('appCommon:test'));
  // No context menu on Windows either: with one set Electron shows it itself on a right click.
  const click = (right: boolean, bounds: Rectangle) => {
    trayClick(right, bounds, {
      desktop, toPlacement: (b) => space.fromDip(b),
      popUpMenu: () => tray?.popUpContextMenu(Menu.buildFromTemplate(trayContextMenu(shellPlatform(),
        { ...menus.state(), devMode: settingsNow().dev_mode as boolean }, { ...menus.ports(), checkUpdates }, windowHotkeys(peekObject(), shellPlatform())))),
      log: companionLog,
    });
  };
  tray.on('click', (_e, bounds) => click(false, bounds));
  tray.on('right-click', (_e, bounds) => click(true, bounds));
  if (traits().themedTrayIcon) nativeTheme.on('updated', () => menus.refreshIcon());
  menus.refreshIcon();
  // The theme before any window opens; the main window's glass again when the system's reduce transparency changes.
  applyAppearanceNow();
  nativeTheme.on('updated', applyAppearanceNow);
  // The main window only for a config error or an empty roster; a first run gets the guide.
  const start = startupWindow({ configError: configError !== null, characters: config.characters.length,
    onboardingDone: configError === null && !guide.firstRun() });
  // A config error takes the front, an empty roster does not.
  if (start.open === 'main') openMainAt(start.route, configError !== null);
  else if (start.open === 'onboarding') guide.begin();
  else if (process.argv.includes(SHOW_MAIN)) openMainAt('/home', false);
  started();
  updater.start();
  const report = () => { childFaults.collect(); void flushLogs().then(() => errorReports.send()); };
  after(60_000, report);
  setInterval(report, REPORTING.every * 1000).unref();
  setInterval(() => void machineLog.sample(), MEMORY.everyMs).unref();
  // A test run records what came up, then quits as the tray's 退出 does.
  const quitAfter = quitAfterFromArgs(process.argv);
  if (quitAfter !== null) {
    setTimeout(() => {
      log(`QUIT_AFTER ${quitAfter}s main_window=${mainWindow.window?.isVisible() ? 'shown' : 'not shown'} url=${mainWindow.window?.webContents.getURL() ?? ''} tray=${tray !== null}`);
      app.quit();
    }, quitAfter * 1000);
  }
});
