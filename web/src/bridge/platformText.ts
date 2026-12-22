// Key and file-manager wording on the shell's platform: the macOS text is the source, Windows gets its own words.
import type { BlacklistField } from '../domain/wire';
import i18next from '../i18n';
import type { AgenticComplexBridge } from './protocol';

export type ShellPlatform = AgenticComplexBridge['platform'];

/** In-window shortcuts: the page reads ⌘ as Ctrl on Windows. */
const PAGE_WORDS: Readonly<Record<string, string>> = { '⌘': 'Ctrl', '⌃': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' };
/** Global hot keys: `command` is the Windows key there. */
const HOTKEY_WORDS: Readonly<Record<string, string>> = { ...PAGE_WORDS, '⌘': 'Win' };

/** Not getBridge(): modules the fake bridge imports use this too. A plain browser counts as macOS. */
export function shellPlatform(): ShellPlatform {
  return window.agenticComplex?.platform ?? 'mac';
}

function spell(text: string, words: Readonly<Record<string, string>>): string {
  // A word joins the key after it with +, not the text after a cap (`右⌥`, `⌃、⌥`).
  return text.replace(/[⌘⌃⌥⇧]/g, (glyph: string, at: number) => words[glyph] + (/^[^\s、，。）)]/.test(text.slice(at + 1)) ? '+' : ''));
}

/** A main-window shortcut hint: `⌘K` stays on macOS, `Ctrl+K` on Windows. */
export function keyText(text: string, platform: ShellPlatform = shellPlatform()): string {
  return platform === 'windows' ? spell(text, PAGE_WORDS) : text;
}

/** A global hot key's caps: `⌃⌥L` stays on macOS, `Ctrl+Alt+L` on Windows, ⌘ there being the Windows key. */
export function hotkeyText(caps: string, platform: ShellPlatform = shellPlatform()): string {
  return platform === 'windows' ? spell(caps, HOTKEY_WORDS) : caps;
}

/** 组件's GPU memory bar: the share of the unified memory the GPU holds on macOS, the card's own memory on Windows. */
export function gpuMemoryText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'settingsGroups:components.load.gpuMemory' : 'settingsGroups:components.load.unifiedMemory');
}

/** 调整半身's switch that lays her box over the bar at the screen's bottom: the Dock on macOS, the taskbar on Windows. */
export function coverBarText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'surfaces:camera.coverWindows' : 'surfaces:camera.cover');
}

/** The system's settings app, as the guide's permission rows and toasts name it: 「系统设置」 on macOS, 「设置」 on Windows. */
export function systemSettingsText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'onboarding:perm.settingsWin' : 'onboarding:perm.settingsMac');
}

/** The push-to-talk row's note on the one key that may stand alone: right ⌥ on macOS, right Ctrl or Alt on Windows. */
export function pttKeyText(platform: ShellPlatform = shellPlatform()): string {
  return platform === 'windows' ? i18next.t('onboarding:voice.pttKeyWin') : i18next.t('onboarding:voice.pttKeyMac');
}

/** Windows asks for the microphone only, so the guide's voice section says so there; macOS has no such note. */
export function micOnlyText(platform: ShellPlatform = shellPlatform()): string | undefined {
  return platform === 'windows' ? i18next.t('onboarding:voice.micOnly') : undefined;
}

/** 工作区's path before one is picked: agentd's default folder under the user's home, as each system writes it. */
export function defaultWorkspaceText(platform: ShellPlatform = shellPlatform()): string {
  return platform === 'windows' ? '%USERPROFILE%\\AgenticComplex' : '~/AgenticComplex';
}

/** Only the Windows shell keeps a desktop shortcut, so only there does 通用 offer the row. */
export function hasDesktopShortcut(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'windows';
}

/** Windows shows no prompt for notifications: the setting is read, and changed in the system's settings only. */
export function asksForNotifications(platform: ShellPlatform = shellPlatform()): boolean {
  return platform !== 'windows';
}

/** 通用's 截图时隐藏 note: capture protection on Windows; on macOS a hide on recording, naming the key that shows her again when one is set. */
export function capHideText(hideKey: string, platform: ShellPlatform = shellPlatform()): string {
  if (platform === 'windows') return i18next.t('settingsGroups:general.capHide.windows');
  return hideKey ? i18next.t('settingsGroups:general.capHide.macKey', { key: hotkeyText(hideKey, platform) }) : i18next.t('settingsGroups:general.capHide.mac');
}

/** 窗口背景's info, naming the system setting that makes it opaque. */
export function winBgInfoText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'settingsGroups:general.winBg.infoWindows' : 'settingsGroups:general.winBg.infoMac');
}

/** 减少动效's info, naming the system setting it follows. */
export function reduceMotionInfoText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'settingsGroups:general.reduceMotion.infoWindows' : 'settingsGroups:general.reduceMotion.infoMac');
}

/** 登录时启动's status while on, naming where each system lists login items. */
export function loginOnText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'settingsGroups:general.login.onWindows' : 'settingsGroups:general.login.onMac');
}

/** The toast for a combo the system cannot register, with each system's modifier rule. */
export function hotkeyInvalidText(combo: string, platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'settingsGroups:keys.invalidWindows' : 'settingsGroups:keys.invalidMac', { combo: hotkeyText(combo, platform) });
}

/** 按住说话's desc: the right-hand key it alone may use by itself, right ⌥ on macOS, right Ctrl or Alt on Windows. */
export function pttDescText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'settingsGroups:keys.desc.pttWindows' : 'settingsGroups:keys.desc.ptt');
}

/** A hot key row on ⌃Space: the input switch it collides with, as each system names it. */
export function inputSwitchClashText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'settingsGroups:keys.clashWindows' : 'settingsGroups:keys.clashMac');
}

/** 「在 Finder 中显示」 and its toasts name 资源管理器 on Windows. */
export function revealText(text: string, platform: ShellPlatform = shellPlatform()): string {
  return platform === 'windows' ? text.replace(i18next.t('shell:platform.mac.fileManager'), i18next.t('shell:platform.win.fileManager')) : text;
}

/** A folder under the user's home, short: `%LOCALAPPDATA%\…` on Windows, `~/Library/…` on macOS. */
export function shortDir(path: string, platform: ShellPlatform = shellPlatform()): string {
  return platform === 'windows' ? path.replace(/^.*?\\AppData\\Local(?=\\|$)/i, '%LOCALAPPDATA%') : path.replace(/^.*?(?=Library)/, '~/');
}

/** The toast after 「在 Finder 中显示」 on a stack card: it names 资源管理器 on Windows. */
export function revealedKey(platform: ShellPlatform = shellPlatform()): 'surfaces:stack.toast.revealedWindows' | 'surfaces:stack.toast.revealed' {
  return platform === 'windows' ? 'surfaces:stack.toast.revealedWindows' : 'surfaces:stack.toast.revealed';
}

/** The key the command wheel's help line waits on: Ctrl on Windows, where ⌘ is the Windows key; ⌘ on macOS. */
export function commandKey(platform: ShellPlatform = shellPlatform()): { key: 'Control' | 'Meta'; down: (e: KeyboardEvent) => boolean } {
  return platform === 'windows' ? { key: 'Control', down: (e) => e.ctrlKey } : { key: 'Meta', down: (e) => e.metaKey };
}

/** 约 X GB 显存 on Windows, 约 X GB 内存 on macOS: a component's or model's memory on this machine. */
export function memoryGibText(gib: number, platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'settingsGroups:breeze.vram' : 'settingsGroups:breeze.ram', { gb: gib.toFixed(1) });
}

/** Whether built-in GPT-SoVITS' speaking memory is known here: measured on Windows only. */
export function knowsGsvMemory(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'windows';
}

/** The guide's API key row once a key is saved, naming where each system keeps it. */
export function keyStoredText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'onboarding:chat.keyStoredWin' : 'onboarding:chat.keyStoredMac');
}

/** What the mocap service's install asks of this machine. */
export function mocapNeedsText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'settingsGroups:components.mocap.needsWindows' : 'settingsGroups:components.mocap.needsMac');
}

/** 屏幕识读's refusal of a browser window whose private state is unknown: macOS needs Automation, Windows checks only Chrome and Edge. */
export function browserUnknownText(platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' ? 'appCommon:look.browserUnknownWindows' : 'appCommon:look.browserUnknown');
}

/** The exclusion and allow lists' example for a type: 应用 ID is a bundle id on macOS, the program's file name on Windows. */
export function listHintText(field: BlacklistField, platform: ShellPlatform = shellPlatform()): string {
  return i18next.t(platform === 'windows' && field === 'bundle_ids' ? 'settings:lists.field.bundle_ids.hintWindows' : `settings:lists.field.${field}.hint`);
}

/** A settings row's Windows wording, on the Windows shell only; undefined elsewhere. */
export function windowsOnly<T>(text: T | undefined, platform: ShellPlatform = shellPlatform()): T | undefined {
  return platform === 'windows' ? text : undefined;
}
