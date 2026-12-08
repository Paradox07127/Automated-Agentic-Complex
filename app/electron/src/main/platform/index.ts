// The only module that reads process.platform; the rest of the shell asks it.
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import type { App, BaseWindow, BrowserWindow, BrowserWindowConstructorOptions, NativeImage, Rectangle, WebContents } from 'electron';
import { IDS, type ShellPlatform } from '../../common/config.ts';
import type { PanelKind } from '../../common/desktop-layout.ts';
import type { Rect } from '../../common/placement.ts';
import { isLocalPath } from '../../common/routes.ts';
import type { HelperReply } from '../helper/client.ts';
import type { PipeAddon } from '../preview/pipe.ts';
import type { MacAddon } from '../preview/window.ts';
import { dipRect, DisplayKeys, type ElectronScreen, type PlacementSpace, placementSpace } from './screens.ts';

const mac = process.platform === 'darwin';

/** The platform the settings and the renderer's supervisor are told. */
export function shellPlatform(): ShellPlatform {
  return process.platform === 'win32' ? 'windows' : 'mac';
}

/** Windows's known folders from `env`, each at its default place when its variable is unset or empty. */
export function windowsFolders(env: Readonly<Record<string, string | undefined>>, home = homedir()):
  { appData: string; localAppData: string; systemRoot: string; programFiles: string } {
  return { appData: env.APPDATA || win32.join(home, 'AppData', 'Roaming'), localAppData: env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'),
    systemRoot: env.SystemRoot || 'C:\\Windows', programFiles: env.ProgramFiles || 'C:\\Program Files' };
}

/**
 * The installed app's support dir, agentd's state dir and the page logs' dir: under ~/Library on macOS; on Windows the
 * roaming `%APPDATA%\Agentic Complex` and, outside it, the machine-local `%LOCALAPPDATA%\Agentic Complex\agentd` and
 * `\Logs`.
 */
export function defaultDirs(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env,
  home = homedir()): { supportDir: string; agentdStateDir: string; webLogsDir: string } {
  if (platform !== 'win32') {
    return { supportDir: posix.join(home, IDS.companionSupportDir), agentdStateDir: posix.join(home, IDS.agentdStateDir),
      webLogsDir: posix.join(home, IDS.webLogsDir) };
  }
  const folders = windowsFolders(env, home), local = win32.join(folders.localAppData, 'Agentic Complex');
  return { supportDir: win32.join(folders.appData, 'Agentic Complex'),
    agentdStateDir: win32.join(local, 'agentd'), webLogsDir: win32.join(local, 'Logs') };
}

/** The pids of lsof's `-Fp` output. */
export function lsofPids(stdout: string): number[] {
  return stdout.split('\n').filter((l) => l.startsWith('p')).map((l) => Number(l.slice(1))).filter(Number.isInteger);
}

/** The pids of `netstat -a -n -o`'s TCP rows on local `port` without a remote port, the listening ones in any language. */
export function netstatListeners(stdout: string, port: number): number[] {
  const pids = stdout.split(/\r?\n/).map((l) => /^\s*TCP\s+\S+:(\d+)\s+\S+:(\d+)\s.*?(\d+)\s*$/i.exec(l))
    .filter((m) => m !== null && Number(m[1]) === port && m[2] === '0').map((m) => Number(m![3]));
  return [...new Set(pids)];
}

/** The command that lists who listens on a TCP port, and its output read as pids: lsof on macOS, netstat on Windows. */
export function portOwnersCommand(port: number, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env):
  { file: string; args: string[]; pids(stdout: string): number[] } {
  if (platform !== 'win32') return { file: '/usr/sbin/lsof', args: ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], pids: lsofPids };
  return { file: win32.join(windowsFolders(env).systemRoot, 'System32', 'netstat.exe'), args: ['-a', '-n', '-o'],
    pids: (stdout) => netstatListeners(stdout, port) };
}

/** No Dock icon on macOS. */
export function hideFromDock(app: App): void {
  if (mac) app.setActivationPolicy('accessory');
}

/** Windows shows a toast only for an app with an AppUserModelID, which the portable exe has no installer to set; macOS
 *  takes the bundle's id. Before the first `Notification`. */
export function setNotificationId(app: Pick<App, 'setAppUserModelId'>, platform: ShellPlatform = shellPlatform()): void {
  if (platform === 'windows') app.setAppUserModelId(IDS.appId);
}

/** `app.info`'s `os` without the version. */
export function osName(): string {
  return mac ? 'macOS' : process.platform === 'win32' ? 'Windows' : process.platform;
}

/** macOS draws a template image in the menu bar's own colour. */
export function trayImage(image: NativeImage): NativeImage {
  if (mac) image.setTemplateImage(true);
  return image;
}

/** C3's transport: the Companion listens on a Unix socket on macOS; on Windows it connects to the renderer's named pipe. */
export function c3Transport(): 'unix' | 'pipe' {
  return process.platform === 'win32' ? 'pipe' : 'unix';
}

/** The addon built to `path`: native/mac/preview.m on macOS, native/win/preview.cpp (the preview's pipe, under PipeTransport)
 *  on Windows. */
export function previewAddon(path: string): { mac: MacAddon } | { pipe: PipeAddon } {
  const addon: unknown = createRequire(import.meta.url)(path);
  return mac ? { mac: addon as MacAddon } : { pipe: addon as PipeAddon };
}

/** Chromium switches set before the app is ready. On Windows the GPU process takes the first adapter of DXGI's
 *  high-performance order, as the efw does (device.cpp), so the preview's shared textures open on the GPU that drew them;
 *  by default Chromium may take another GPU of a two-GPU machine. */
export function chromiumSwitches(platform: ShellPlatform = shellPlatform()): string[] {
  return platform === 'windows' ? ['force_high_performance_gpu'] : [];
}

/** How the shell asks agentd to stop: SIGTERM on macOS; Windows has none, so closing agentd's stdin (agentd_launcher.py). */
export function agentdStopRequest(): 'sigterm' | 'stdin' {
  return process.platform === 'win32' ? 'stdin' : 'sigterm';
}

/**
 * The C12 platform helper: in a packaged app (`contents`, from packaged.ts `packagedContents`) `MacOS/ac-helper` in the
 * macOS app's `Contents`, `bin\ac-helper.exe` in the Windows portable directory; otherwise the build output under `appDir`
 * (the repo's app/): `swift build -c release` in app/helpers/mac on macOS, app\helpers\windows\build.bat on Windows.
 */
export function helperExecutable(appDir: string, platform: NodeJS.Platform = process.platform, contents: string | null = null): string {
  if (platform === 'win32') {
    return contents === null ? win32.join(appDir, '..', '.local', 'build', 'helper-windows', 'ac-helper.exe') : win32.join(contents, 'bin', 'ac-helper.exe');
  }
  return contents === null ? posix.join(appDir, 'helpers/mac/.build/release/ac-helper') : posix.join(contents, 'MacOS/ac-helper');
}

/** The flags before the script for the component Python: a packaged Windows app's is a plain python.exe, while the macOS
 *  `runtime.python` entrypoint is a wrapper that adds `-I -B` itself. */
export function pythonFlags(packaged: boolean, platform: ShellPlatform = shellPlatform()): string[] {
  return packaged && platform === 'windows' ? ['-I', '-B'] : [];
}

/** The open panel's properties for files or a folder: macOS's one panel takes both; Windows's takes either, so `folder` picks. */
export function filesOrFolderProperties(folder: boolean, platform: NodeJS.Platform = process.platform):
  ('openFile' | 'openDirectory' | 'multiSelections')[] {
  if (platform === 'darwin') return ['openFile', 'openDirectory', 'multiSelections'];
  return folder ? ['openDirectory'] : ['openFile', 'multiSelections'];
}

/** An open panel's file filter; the Windows panel shows only its name, so the name lists the extensions. */
export function fileFilter(name: string, extensions: string[]): { name: string; extensions: string[] } {
  return { name: `${name} (${extensions.map((e) => `*.${e}`).join(';')})`, extensions };
}

/** The panel of a single package import: a package is one `.acchar` file, so it takes a file, never a folder. */
export function packagePickerProperties(): 'openFile'[] {
  return ['openFile'];
}

/**
 * A local absolute path as `open.*` takes it: `isLocalPath` on macOS; on Windows drive-absolute (`C:\…` or `C:/…`) or
 * UNC (`\\server\share\…`), at most 4096 UTF-8 bytes, without control characters or `..` components.
 */
export function localPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return isLocalPath(path);
  // eslint-disable-next-line no-control-regex
  // `\\.\` and `\\?\` are the device and extended namespaces, not a server.
  return (/^[A-Za-z]:[\\/]/.test(path) || /^\\\\(?![.?][\\/])[^\\/]+[\\/][^\\/]+/.test(path))
    && new TextEncoder().encode(path).length <= 4096
    && !/[\u0000-\u001f\u007f-\u009f]/.test(path)
    && !path.split(/[\\/]/).includes('..');
}

/** Where `wt.exe`, Windows Terminal's App Execution Alias, may be: each `PATH` directory, then the aliases' own folder. */
export function windowsTerminalPaths(env: Readonly<Record<string, string | undefined>>): string[] {
  const dirs = (env.PATH ?? '').split(';').map((d) => d.replaceAll('"', '')).filter((d) => d !== '');
  return [...dirs, win32.join(windowsFolders(env).localAppData, 'Microsoft', 'WindowsApps')].map((d) => win32.join(d, 'wt.exe'));
}

/**
 * How Windows runs `command` the user confirmed, in `cwd`, in a console left open after it: cmd.exe `/s /k " command"`,
 * whose /s takes the text between the first and the last quote as typed. In a new tab of the last used Windows Terminal
 * window at `wt`, which quotes an argument with a space and starts a new command at each `;` without a backslash before it;
 * without one, in a window of its own that Windows PowerShell starts, every string a literal of its encoded script.
 */
export function windowsTerminalLaunch(command: string, cwd: string, wt: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env): { file: string; args: string[] } {
  const system32 = win32.join(windowsFolders(env).systemRoot, 'System32'), cmd = win32.join(system32, 'cmd.exe');
  if (wt !== null) {
    const escaped = (s: string) => s.replaceAll(';', '\\;');
    return { file: wt, args: ['-w', '0', 'new-tab', '-d', escaped(cwd), cmd, '/s', '/k', escaped(` ${command}`)] };
  }
  // PowerShell's single quotes include ‘ ’ ‚ ‛; a literal doubles each.
  const literal = (s: string) => `'${s.replace(/['\u2018-\u201b]/g, '$&$&')}'`;
  const script = [`$i = New-Object System.Diagnostics.ProcessStartInfo ${literal(cmd)}, ${literal(`/s /k " ${command}"`)}`,
    `$i.WorkingDirectory = ${literal(cwd)}`, '$i.UseShellExecute = $true', '[void][System.Diagnostics.Process]::Start($i)'].join('\n');
  return { file: win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] };
}

/** The placement space and C3's coordinates over Electron's `screen` (screens.ts), naming displays by `keys` on Windows. */
export function c3Space(screen: ElectronScreen, keys?: DisplayKeys): PlacementSpace {
  return placementSpace(screen, shellPlatform(), keys);
}

/** Windows's display keys over the helper's `request`; null on macOS, whose display ids outlast a restart. */
export function displayKeys(request: (op: string) => Promise<HelperReply>, log: (line: string) => void): DisplayKeys | null {
  return shellPlatform() === 'windows' ? new DisplayKeys(request, log) : null;
}

/** `dipRect` for this platform: a placement space rect as an Electron DIP rect. */
export function c3Dip(screen: ElectronScreen): (r: Rect) => Rectangle {
  return dipRect(screen, shellPlatform());
}

/**
 * A desktop panel's window: transparent, borderless, without a shadow; on macOS a non-activating panel, on Windows
 * unfocusable (`WS_EX_NOACTIVATE`), so a click in it activates nothing. A panel that takes typing turns focusable only
 * while it does (DesktopPanel's `makeKey`); every overlay shows with `showInactive`.
 */
export function overlayOptions(platform: ShellPlatform = shellPlatform()): BrowserWindowConstructorOptions {
  return {
    show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, enableLargerThanScreen: true,
    ...(platform === 'mac' ? { type: 'panel', roundedCorners: false } : { focusable: false }),
  };
}

/** A page window's frame (the main window, the guide): on macOS the page draws up to the top edge and its top bar holds
 *  the traffic lights; Windows keeps the system frame. */
export function pageWindowOptions(platform: ShellPlatform = shellPlatform()): BrowserWindowConstructorOptions {
  return platform === 'mac' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 17 } } : {};
}

/** Each document of a `pageWindowOptions` window gets `--ef-chrome-left`, the room its top bar leaves for the traffic lights. */
export function insertPageChrome(contents: WebContents, platform: ShellPlatform = shellPlatform()): void {
  if (platform === 'mac') contents.on('dom-ready', () => void contents.insertCSS(':root { --ef-chrome-left: 84px; }'));
}

/** Each overlay window: the desktop panels, 调整大小, 调整镜头, the computer control approval and 雷霆大字. */
export type Overlay = PanelKind | 'resize' | 'camera' | 'control' | 'title';

/**
 * The overlays' stacking, lowest first, as levels over the avatar window's status level (25): bubble, chip and 雷霆大字, her
 * hover buttons, the full-screen 调整大小 and 调整镜头 frames over those while they edit, the command layer and the console
 * at NSPopUpMenuWindowLevel (101), and the computer control approval over all of them. macOS keeps a higher level in
 * front. Windows has no levels: every overlay is topmost alike and a shown one stays where it was in the order, so
 * `makeOverlay` raises the shown overlays by these levels; the avatar window goes topmost behind them.
 */
export const OVERLAY_LEVELS: Readonly<Record<Overlay, number>> = {
  bubble: 1, chip: 1, title: 1, dock: 2, resize: 4, camera: 4, cmd: 76, console: 76, control: 77,
};

/** The windows `makeOverlay` made. Only their owner closes them: one closed otherwise is gone until the app starts again. */
const overlays = new WeakSet<BaseWindow>();

/** Windows: each overlay window not yet closed, with its level. */
const windowsOverlays = new Map<BrowserWindow, number>();

/** Windows: the shown overlays to the front, lowest level first, so a higher level ends in front. `moveTop` is the only
 *  call that does it: `showInactive` leaves a window where it was in the order. */
export function raiseOverlays(): void {
  [...windowsOverlays].filter(([w]) => !w.isDestroyed() && w.isVisible()).sort((a, b) => a[1] - b[1]).forEach(([w]) => w.moveTop());
}

export function isOverlay(win: BaseWindow): boolean {
  return overlays.has(win);
}

/**
 * `overlay`'s place in OVERLAY_LEVELS, on every Space and over fullscreen apps, clicks
 * passing through until the pointer reaches an interactive region, and on macOS clicks in it never activating the app
 * (`_setPreventsActivation:`; on Windows `overlayOptions` already made it unfocusable, and each show or focus raises
 * the shown overlays); `addon` is the macOS one, null elsewhere.
 */
export function makeOverlay(win: BrowserWindow, overlay: Overlay, addon: Pick<MacAddon, 'setPreventsActivation'> | null,
  platform: ShellPlatform = shellPlatform()): void {
  overlays.add(win);
  // On Windows Electron puts a window at 'status' (and the other macOS panel levels) behind the taskbar, out of the
  // topmost band whenever the taskbar is not topmost, under her; 'screen-saver' is plain topmost there.
  win.setAlwaysOnTop(true, platform === 'windows' ? 'screen-saver' : 'status', OVERLAY_LEVELS[overlay]);
  if (platform === 'windows') {
    windowsOverlays.set(win, OVERLAY_LEVELS[overlay]);
    win.on('show', raiseOverlays);
    win.on('focus', raiseOverlays);
    win.on('closed', () => windowsOverlays.delete(win));
  }
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setIgnoreMouseEvents(true, { forward: true });
  if (mac) win.setHiddenInMissionControl(true);
  if (mac && addon) addon.setPreventsActivation(win.getNativeWindowHandle());
}

/** StackSource's sound for a new approval or a `sound` announcement: NSSound Glass on macOS, `beep` (Electron's) elsewhere. */
export function playAlert(beep: () => void): void {
  if (mac) execFile('/usr/bin/afplay', ['/System/Library/Sounds/Glass.aiff'], { windowsHide: true }, () => {});
  else beep();
}
