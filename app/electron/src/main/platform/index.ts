// The only module that reads process.platform; the rest of the shell asks it.
import { execFile } from 'node:child_process';
import { chmodSync, readlinkSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, hostname } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import type {
  App, BaseWindow, BrowserWindow, BrowserWindowConstructorOptions, NativeImage, Rectangle, SystemPreferences, Tray, WebContents,
} from 'electron';
import { appKitY, type HelperY, helperY } from '../../common/attention.ts';
import { IDS } from '../../common/config.ts';
import type { PanelKind } from '../../common/desktop-layout.ts';
import { i18n } from '../../common/i18n.ts';
import type { Rect } from '../../common/placement.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import type { PipeAddon } from '../preview/pipe.ts';
import type { MacAddon } from '../preview/window.ts';
import { dipRect, DisplayKeys, type ElectronScreen, type PlacementSpace, placementSpace } from './screens.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

const mac = process.platform === 'darwin';

/** The helper reports global points on macOS and physical pixels on Windows, y down on both. */
export function captureBounds(screen: ElectronScreen, rect: Rectangle): Rectangle {
  return mac ? rect : screen.dipToScreenRect!(null, rect);
}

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
 * The installed app's support dir (preparePackaged's), agentd's state dir and the page logs' dir: under ~/Library on macOS;
 * on Windows the roaming `%APPDATA%\<app id>` and, outside it, the machine-local `%LOCALAPPDATA%\Agentic Complex\agentd`
 * and `\Logs`.
 */
export function defaultDirs(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env,
  home = homedir()): { supportDir: string; agentdStateDir: string; webLogsDir: string } {
  if (platform !== 'win32') {
    return { supportDir: posix.join(home, IDS.companionSupportDir), agentdStateDir: posix.join(home, IDS.agentdStateDir),
      webLogsDir: posix.join(home, IDS.webLogsDir) };
  }
  const folders = windowsFolders(env, home), local = win32.join(folders.localAppData, 'Agentic Complex');
  return { supportDir: win32.join(folders.appData, IDS.appId),
    agentdStateDir: win32.join(local, 'agentd'), webLogsDir: win32.join(local, 'Logs') };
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
  if (platform !== 'win32') {
    return { file: '/usr/sbin/lsof', args: ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpcu'], pids: (stdout) => lsofListeners(stdout).map((l) => l.pid) };
  }
  return { file: win32.join(windowsFolders(env).systemRoot, 'System32', 'netstat.exe'), args: ['-a', '-n', '-o'],
    pids: (stdout) => netstatListeners(stdout, port) };
}

/** The ssh client: on Windows the system's OpenSSH. */
export function sshPath(platform: ShellPlatform = shellPlatform(), env: NodeJS.ProcessEnv = process.env): string {
  return platform === 'windows' ? win32.join(windowsFolders(env).systemRoot, 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh';
}

export interface Listener { pid: number; uid: number | undefined; command: string }

/** `lsof -Fpcu` output as listeners; a process missing its uid or command is left out. */
function lsofListeners(stdout: string): Listener[] {
  const listeners: Listener[] = [];
  let pid: number | undefined, uid: number | undefined, command: string | undefined;
  const flush = () => { if (pid !== undefined && uid !== undefined && command !== undefined) listeners.push({ pid, uid, command }); };
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('p')) {
      flush();
      pid = Number(line.slice(1));
      uid = command = undefined;
    } else if (line.startsWith('u')) uid = Number(line.slice(1));
    else if (line.startsWith('c')) command = line.slice(1);
  }
  flush();
  return listeners;
}

/** The image name in the first CSV field of `tasklist /FO CSV /NH`; undefined for its no-match notice. */
function tasklistImage(stdout: string): string | undefined {
  return /^"([^"]*)"/.exec(stdout.trim())?.[1];
}

const output = (file: string, args: string[]) => new Promise<string | null>((resolve) => {
  execFile(file, args, { windowsHide: true }, (error, stdout) => resolve(error ? null : stdout));
});

/** The TCP listeners on `port`: lsof's on macOS; on Windows netstat's pids, each named by tasklist and with no uid.
 *  Empty when the command is missing or finds none. */
export async function portListeners(port: number, platform: ShellPlatform = shellPlatform(), env: NodeJS.ProcessEnv = process.env): Promise<Listener[]> {
  const owners = portOwnersCommand(port, platform === 'windows' ? 'win32' : 'darwin', env);
  const stdout = await output(owners.file, owners.args);
  if (stdout === null) return [];
  if (platform !== 'windows') return lsofListeners(stdout);
  const tasklist = win32.join(windowsFolders(env).systemRoot, 'System32', 'tasklist.exe');
  // A pid tasklist cannot name stays in with no command, so the port is not taken as ours.
  return Promise.all(owners.pids(stdout).map(async (pid) => {
    const row = await output(tasklist, ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
    return { pid, uid: undefined, command: (row === null ? undefined : tasklistImage(row)) ?? '' };
  }));
}

/** Whether a taken port is served only by this user's ssh: by uid and `ssh` on macOS, by the image `ssh.exe` on Windows. */
export function ownSshListeners(listeners: Listener[], platform: ShellPlatform = shellPlatform(), uid = process.getuid?.()): boolean {
  const ours = (l: Listener) => (platform === 'windows' ? l.command.toLowerCase() === 'ssh.exe' : l.uid === uid && l.command === 'ssh');
  return listeners.length > 0 && listeners.every(ours);
}

/** The user's 图片 folder, which Windows may have moved (OneDrive, another drive); `~/Pictures` while the system gives none. */
export function picturesFolder(app: Pick<App, 'getPath'>, home = homedir()): string {
  try {
    return app.getPath('pictures');
  } catch {
    return join(home, 'Pictures');
  }
}

/** No Dock icon on macOS. */
export function hideFromDock(app: App): void {
  if (mac) app.setActivationPolicy('accessory');
}

/** Windows shows a toast only for an app with an AppUserModelID, known to Windows from the installed
 *  app's shortcut or a portable copy's own key (windows-notifications.ts); macOS takes the bundle's id. Before the first `Notification`. */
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

/** The Windows notification area icon is drawn square in the theme's colour, again at each theme change; macOS's menu bar
 *  colours its template image itself. */
export function themedTrayIcon(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'windows';
}

/** The title beside the menu bar icon on macOS; Windows has none, and its tooltip says the same. */
export function setTrayTitle(tray: Pick<Tray, 'setTitle'>, title: () => string, platform: ShellPlatform = shellPlatform()): void {
  if (platform === 'mac') tray.setTitle(title());
}

/** Whether a tray click with Option held is a click of its own (it pops the menu up): macOS's; Windows has no option click. */
export function trayOptionClick(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'mac';
}

/** Whether the app menu's Command+ key equivalents work: macOS's menu bar has them; Windows has no menu bar, so the main
 *  window reads Ctrl+ keys itself and a menu shows no Command+ key. */
export function menuBarKeys(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'mac';
}

/** Whether right Ctrl alone is a hot key: the Windows helper reads it; the macOS one knows no right Ctrl alone. */
export function loneRightControl(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'windows';
}

/** `listener` hears each change of the system's reduce motion that nativeTheme does not report: macOS's accessibility display
 *  options; Windows's come through nativeTheme. */
export function onAccessibilityDisplayChange(preferences: Pick<SystemPreferences, 'subscribeWorkspaceNotification'>, listener: () => void,
  platform: ShellPlatform = shellPlatform()): void {
  if (platform === 'mac') preferences.subscribeWorkspaceNotification('NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification', listener);
}

/** Whether the app opens at login, read only by the instance that owns the system login item, else null: on macOS the one on
 *  the default support dir; on Windows the installed `launcher`'s, unless `--config` (`explicitConfig`) names another. */
export function openAtLogin(app: Pick<App, 'getLoginItemSettings'>, defaultSupportDir: boolean, launcher: string | null, explicitConfig: boolean,
  platform: ShellPlatform = shellPlatform()): boolean | null {
  if (platform === 'mac') return defaultSupportDir ? app.getLoginItemSettings().openAtLogin : null;
  if (explicitConfig || !launcher) return null;
  // openAtLogin compares only the Run value; a switch-off under Startup apps shows in executableWillLaunchAtLogin.
  const launches = (s: ReturnType<App['getLoginItemSettings']>) => s.openAtLogin && s.executableWillLaunchAtLogin;
  return launches(app.getLoginItemSettings({ path: launcher })) || launches(app.getLoginItemSettings());
}

/** Velopack's uninstall hook: drops the installed `launcher`'s login item. It runs before ready, and Electron names the Run value
 *  after the app id, so the id is set first, as the running app sets it. */
export function forgetLoginItem(app: Pick<App, 'setAppUserModelId' | 'setLoginItemSettings'>, launcher: string,
  platform: ShellPlatform = shellPlatform()): void {
  setNotificationId(app, platform);
  app.setLoginItemSettings({ path: launcher, openAtLogin: false });
}

/** The GPUs a first launch's 画质总档 weighs: Windows's, from `read`; on macOS none, as machineQuality knows the chip by the CPU's name. */
export function qualityGpus<T>(read: () => Promise<T[] | null>, platform: ShellPlatform = shellPlatform()): Promise<T[] | null> {
  return platform === 'windows' ? read() : Promise.resolve([]);
}

/** The packaged app around `resources`: the .app bundle on macOS (`Contents/Resources`), the portable directory on Windows. */
export function packagedAppDir(resources: string, platform: ShellPlatform = shellPlatform()): string {
  return platform === 'windows' ? dirname(resources) : dirname(dirname(resources));
}

/** Where a packaged app (`contents`) keeps its build number and how to read it: CFBundleVersion of `Info.plist` (XML, as
 *  package_app.py writes it) on macOS; on Windows, which has no Info.plist, the host component's `version`. Null without one. */
export function buildRecord(contents: string, log: (line: string) => void, platform: ShellPlatform = shellPlatform()):
  { file: string; build(text: string): string | null } {
  if (platform === 'windows') {
    const file = join(contents, 'resources', 'components', 'host', 'component.json');
    return { file, build: (text) => {
      let version: unknown;
      try {
        version = (JSON.parse(text) as Record<string, unknown>).version;
      } catch (e) {
        log(`build version not read from ${file}: ${errorText(e)}`);
      }
      return typeof version === 'string' && version !== '' ? version : null;
    } };
  }
  return { file: join(contents, 'Info.plist'), build: (text) => /<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(text)?.[1] ?? null };
}

/** A native host wrapper script runs on macOS only with its owner's exec bit; Windows runs a `.cmd` by its name and has no
 *  file modes. */
export function makeOwnerExecutable(path: string, platform: ShellPlatform = shellPlatform()): void {
  if (platform === 'mac') chmodSync(path, 0o700);
}

/** Whether Chromium's single-instance lock in `userData` names a running instance; true when that cannot be told. macOS: the
 *  `SingletonLock` symlink to `<host>-<pid>`; Windows: `lockfile`, which Chromium opens delete-on-close, so it exists only
 *  while its owner runs. */
export function singletonLockHeld(userData: string, platform: ShellPlatform = shellPlatform(), host = hostname(),
  alive: (pid: number) => boolean = processAlive): boolean {
  const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
  if (platform === 'windows') {
    try {
      statSync(join(userData, 'lockfile'));
      return true;
    } catch (e) {
      return !missing(e);
    }
  }
  let target: string;
  try {
    target = readlinkSync(join(userData, 'SingletonLock'));
  } catch (e) {
    return !missing(e);
  }
  const cut = target.lastIndexOf('-'), pid = Number(target.slice(cut + 1));
  if (cut < 0 || target.slice(0, cut) !== host || !Number.isInteger(pid) || pid <= 0) return true;
  return alive(pid);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Whether the renderer needs a character's native bundle entry to name a `vulkan_frame`: efw reads its frame table there; the
 *  macOS renderer has none. */
export function rendererNeedsVulkanFrame(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'windows';
}

/** Whether the renderer keeps her out of screen captures itself, told by `--agentic-complex-hide-on-screen-capture`: efw does;
 *  on macOS the shell's give-way loop hides her while the screen is recorded. */
export function rendererExcludesCapture(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'windows';
}

/** Whether the shell shares the desktop from the helper's display captures, which leave her window out (`desktop.start`): on
 *  macOS Chromium's display capture cannot leave out a window, and ScreenCaptureKit ignores `NSWindow.sharingType` since 15.4;
 *  on Windows the renderer keeps her out of every capture itself. */
export function helperSharesDisplays(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'mac';
}

/** The renderer's executable when config.json names none: on macOS the one `fromBundle` reads from the avatar .app; Windows has
 *  no bundle, so none. With the failure the user reads without one. */
export function bundledRenderer(fromBundle: () => string | null, platform: ShellPlatform = shellPlatform()): { executable: string | null; missing: string } {
  if (platform === 'windows') return { executable: null, missing: i18n.t('appMain:renderer.noExecutableWindows') };
  return { executable: fromBundle(), missing: i18n.t('appMain:renderer.noBundleExecutable') };
}

/** A preview frame's shared texture handle as Electron imports it: an IOSurfaceRef on macOS, an NT handle on Windows. */
export function sharedTextureHandle(handle: Buffer, platform: ShellPlatform = shellPlatform()): { ioSurface: Buffer } | { ntHandle: Buffer } {
  return platform === 'windows' ? { ntHandle: handle } : { ioSurface: handle };
}

/** C3's y of the helper's coordinates: macOS's helper reads AppKit's, from the bottom of the main screen; Windows's C3's own. */
export function helperYFor(platform: ShellPlatform = shellPlatform()): HelperY {
  return platform === 'mac' ? appKitY : helperY;
}

/** Whether the helper's `screen_mode` decides `fullscreen`: Windows's reads the shell's mode and a maximized window apart;
 *  macOS's is only the bounds rule, which the shell reads from `screens.list`. */
export function screenModeDecidesFullscreen(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'windows';
}

/** Whether the helper has the system's privacy grants to ask for and the settings page lists all of them: macOS's, each
 *  prompting once; Windows has only the microphone grant and the app's toast setting, both changed in Settings. */
export function grantPrompts(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'mac';
}

/** Whether System Settings' privacy lists add an app dropped on them: macOS before 27.3. From 27.3 they refuse a drop and
 *  list only allowed apps; an app that asked is one of the choices under the list's +. `version` is `process.getSystemVersion()`. */
export function privacyListsTakeDrops(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major < 27 || (major === 27 && minor < 3);
}

/** Terminal runs `command` the user confirmed. */
function runInTerminalScript(command: string): string {
  const quoted = command.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `tell application "Terminal"\nactivate\ndo script "${quoted}"\nend tell`;
}

/** How `command` the user confirmed runs in a terminal: macOS's Terminal through osascript, whose failure carries an AppleScript
 *  error number (`appleScript`); on Windows `windowsTerminalLaunch` in the home folder, with `executable` finding `wt.exe`.
 *  `window`: `file` is itself the terminal the user sees, as only `wt.exe` is. */
export function terminalLaunch(command: string, executable: (paths: string[]) => string | null, platform: ShellPlatform = shellPlatform()):
  { file: string; args: string[]; appleScript: boolean; window: boolean } {
  if (platform === 'windows') {
    const wt = executable(windowsTerminalPaths(process.env));
    return { ...windowsTerminalLaunch(command, homedir(), wt), appleScript: false, window: wt !== null };
  }
  return { file: '/usr/bin/osascript', args: ['-e', runInTerminalScript(command)], appleScript: true, window: false };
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
 *  `runtime.python` entrypoint is a wrapper that adds `-I -B` itself. UTF-8 mode everywhere, so a file opened without an
 *  encoding is not read in the Windows code page. */
export function pythonFlags(packaged: boolean, platform: ShellPlatform = shellPlatform()): string[] {
  return [...packaged && platform === 'windows' ? ['-I', '-B'] : [], '-X', 'utf8'];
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

/**
 * A local absolute path as `open.*` takes it: absolute (`/…` but not `//…` on macOS; drive-absolute `C:\…` or `C:/…` on
 * Windows), at most 4096 UTF-8 bytes, without control characters or `..` components. UNC (`\\server\share\…`) and device
 * (`\\.\…`, `\\?\…`) paths are rejected to prevent outbound SMB authentication or remote file execution.
 */
export function localPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  const win = platform === 'win32';
  const absolute = win ? /^[A-Za-z]:[\\/]/.test(path) : path.startsWith('/') && !path.startsWith('//');
  // eslint-disable-next-line no-control-regex
  return absolute && new TextEncoder().encode(path).length <= 4096 && !/[\u0000-\u001f\u007f-\u009f]/.test(path)
    && !path.split(win ? /[\\/]/ : '/').includes('..');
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
export function displayKeys(request: HelperPort['request'], log: (line: string) => void): DisplayKeys | null {
  return shellPlatform() === 'windows' ? new DisplayKeys(request, log) : null;
}

/** `dipRect` for this platform: a placement space rect as an Electron DIP rect. */
export function c3Dip(screen: ElectronScreen): (r: Rect) => Rectangle {
  return dipRect(screen, shellPlatform());
}

/**
 * A desktop panel's window: transparent, borderless, without a shadow; on macOS a non-activating panel, on Windows
 * unfocusable (`WS_EX_NOACTIVATE`), so a click in it activates nothing. A panel that takes typing turns focusable only
 * while it does (DesktopPanel's `makeKey`); every overlay shows with `showInactive`. On Windows it is also a tool window
 * (`WS_EX_TOOLWINDOW`): `skipTaskbar` alone does not hold, since Electron's `setFocusable(true)` drops `WS_EX_NOACTIVATE` and
 * adds a taskbar button, and a focusable window without the tool style is in the taskbar and Alt+Tab whenever it shows.
 */
export function overlayOptions(platform: ShellPlatform = shellPlatform()): BrowserWindowConstructorOptions {
  return {
    show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, enableLargerThanScreen: true,
    ...(platform === 'mac' ? { type: 'panel', roundedCorners: false } : { type: 'toolbar', focusable: false }),
  };
}

/** 正在准备角色资源's window: on Windows a tool window (`WS_EX_TOOLWINDOW`), out of the taskbar and Alt+Tab like the overlays,
 *  as the app lives in the tray; on macOS unchanged. */
export function preparingWindowOptions(platform: ShellPlatform = shellPlatform()): BrowserWindowConstructorOptions {
  return platform === 'windows' ? { type: 'toolbar', skipTaskbar: true } : {};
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

/** Each overlay window: the desktop panels, 调整大小, 调整镜头, 雷霆大字, her annotations and 桌面打牌. */
export type Overlay = PanelKind | 'resize' | 'camera' | 'title' | 'annotate' | 'cards';

/**
 * The overlays' stacking, lowest first, as levels over the avatar window's status level (25): bubble, chip, 雷霆大字 and 桌面打牌, her
 * hover buttons, her annotations over other apps' windows, the full-screen 调整大小 and 调整镜头 frames over those while they
 * edit, and the command layer and the console
 * at NSPopUpMenuWindowLevel (101) over all of them. macOS keeps a higher level in
 * front. Windows has no levels: every overlay is topmost alike and a shown one stays where it was in the order, so
 * `makeOverlay` raises the shown overlays by these levels; the avatar window goes topmost behind them.
 */
export const OVERLAY_LEVELS: Readonly<Record<Overlay, number>> = {
  bubble: 1, chip: 1, title: 1, cards: 1, dock: 2, annotate: 3, resize: 4, camera: 4, cmd: 76, console: 76,
};

/** The windows `makeOverlay` made. Only their owner closes them: one closed otherwise is gone until the app starts again. */
const overlays = new WeakSet<BaseWindow>();

/** Windows: each overlay window not yet closed. */
const windowsOverlays = new Map<BrowserWindow, Overlay>();

/** Windows: the shown overlays to the front, lowest level first, so a higher level ends in front. `moveTop` is the only
 *  call that does it: `showInactive` leaves a window where it was in the order. */
export function raiseOverlays(): void {
  [...windowsOverlays].filter(([w]) => !w.isDestroyed() && w.isVisible())
    .sort((a, b) => OVERLAY_LEVELS[a[1]] - OVERLAY_LEVELS[b[1]]).forEach(([w]) => w.moveTop());
}

/** Windows: whether screen captures leave out the overlays, as `protectOverlays` was last told. */
let overlaysExcluded: () => boolean = () => false;

/** Her annotations are never in a capture, whatever the setting says. */
function protectOverlay(win: BrowserWindow, overlay: Overlay): void {
  win.setContentProtection(overlay === 'annotate' || overlaysExcluded());
}

/** Windows: screen captures leave out every overlay while `excluded()`, asked now, as one is made and at each show; call it
 *  again when the answer changes. macOS's give-way loop hides her and her panels instead. */
export function protectOverlays(excluded: () => boolean): void {
  overlaysExcluded = excluded;
  for (const [win, overlay] of windowsOverlays) if (!win.isDestroyed()) protectOverlay(win, overlay);
}

export function isOverlay(win: BaseWindow): boolean {
  return overlays.has(win);
}

/** Windows: the addon that gives the foreground back, once `watchForeground` set it. */
let foreground: Pick<PipeAddon, 'giveForeground'> | null = null;

/**
 * Windows: a window that takes the keyboard (the wheel, the collaboration bar) takes the foreground, and Chromium hides a
 * window without activating another, so a hidden key panel kept the foreground and the user's window got no keys; and
 * Chromium hands the foreground of a window that lets go of it or closes to the next visible window down the z-order, often
 * an unfocusable overlay of ours. From now on the Windows addon remembers the last other app's window in the foreground, for
 * `giveForeground`, and gives it back at once from an unfocusable overlay that took it. macOS's non-activating panels never
 * take it; its addon (and none) turns this off.
 */
export function watchForeground(addon: { mac: unknown } | { pipe: Pick<PipeAddon, 'watchForeground' | 'giveForeground'> } | null): boolean {
  foreground = addon !== null && 'pipe' in addon && addon.pipe.watchForeground() ? addon.pipe : null;
  return foreground !== null;
}

/** `win` hands the foreground it holds to the other app's window that had it last (`watchForeground`); whether it did. */
function giveForeground(win: BaseWindow): boolean {
  return foreground !== null && !win.isDestroyed() && foreground.giveForeground(Number(win.getNativeWindowHandle().readBigUInt64LE(0)));
}

/** The collaboration bar lets go of the keyboard: macOS's `blur` hands key back to the window that had it; Windows's activates
 *  the next window down the z-order, often an overlay of ours, so there it gives the foreground back first. */
export function releaseKeyWindow(win: BrowserWindow): void {
  if (!giveForeground(win)) win.blur();
}

/**
 * `overlay`'s place in OVERLAY_LEVELS, on every Space and over fullscreen apps, clicks
 * passing through until the pointer reaches an interactive region, and on macOS clicks in it never activating the app
 * (`_setPreventsActivation:`; on Windows `overlayOptions` already made it unfocusable, each show or focus raises
 * the shown overlays, and one that hides while it holds the foreground gives it back); `addon` is the macOS one, null elsewhere.
 */
export function makeOverlay(win: BrowserWindow, overlay: Overlay, addon: Pick<MacAddon, 'setPreventsActivation'> | null,
  platform: ShellPlatform = shellPlatform()): void {
  overlays.add(win);
  // On Windows Electron puts a window at 'status' (and the other macOS panel levels) behind the taskbar, out of the
  // topmost band whenever the taskbar is not topmost, under her; 'screen-saver' is plain topmost there.
  win.setAlwaysOnTop(true, platform === 'windows' ? 'screen-saver' : 'status', OVERLAY_LEVELS[overlay]);
  if (platform === 'windows') {
    windowsOverlays.set(win, overlay);
    protectOverlay(win, overlay);
    win.on('show', () => protectOverlay(win, overlay));
    win.on('show', raiseOverlays);
    win.on('focus', raiseOverlays);
    win.on('hide', () => giveForeground(win));
    win.on('closed', () => windowsOverlays.delete(win));
  }
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setIgnoreMouseEvents(true, { forward: true });
  if (mac) win.setHiddenInMissionControl(true);
  if (mac && addon) addon.setPreventsActivation(win.getNativeWindowHandle(), overlay === 'annotate');
}

/** StackSource's sound for a new approval or a `sound` announcement: NSSound Glass on macOS, `beep` (Electron's) elsewhere. */
export function playAlert(beep: () => void): void {
  if (mac) execFile('/usr/bin/afplay', ['/System/Library/Sounds/Glass.aiff'], { windowsHide: true }, () => {});
  else beep();
}
