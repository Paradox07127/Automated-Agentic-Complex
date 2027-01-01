// Keys, paths and notes that differ by the shell's platform. A sentence that differs has a `<key>Windows` beside it in protocol/i18n.
import type { BarDoing } from '../../../protocol/ui-bridge/collaboration.mts';
import type { Setting } from '../../../protocol/settings/settings.generated.mts';
import { hotkeyLabel, pressName, windowsKeys } from '../../../protocol/ui-bridge/hotkey.mts';
import i18next from '../i18n';
import type { AgenticComplexBridge } from './protocol';

export type ShellPlatform = AgenticComplexBridge['platform'];

/** Not getBridge(): modules the fake bridge imports use this too. A plain browser counts as macOS. */
export function shellPlatform(): ShellPlatform {
  return window.agenticComplex?.platform ?? 'mac';
}

/** A main-window shortcut hint: `⌘K` stays on macOS, `Ctrl+K` on Windows. */
export function keyText(text: string, platform: ShellPlatform = shellPlatform()): string {
  return platform === 'windows' ? windowsKeys(text, 'Ctrl') : text;
}

/** `hotkeyLabel` on this system, in the display language. */
export function hotkeyText(name: string, platform: ShellPlatform = shellPlatform()): string {
  return hotkeyLabel(name, platform, i18next.t('appCommon:hotkey.right'));
}

/** A hot key's own key on this system. */
export function defaultHotkey(s: Pick<Setting, 'default' | 'windowsDefault'>, platform: ShellPlatform = shellPlatform()): string {
  return (platform === 'windows' ? s.windowsDefault : undefined) ?? String(s.default);
}

/** Whether `e` presses the hot key `name` (config.json's); '' is no key. */
export function presses(e: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>, name: string | undefined): boolean {
  return !!name && pressName({ key: e.key, code: e.code, control: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey }) === name;
}

/** Windows asks for the microphone only, so the guide's voice section says so there; macOS has no such note. */
export function micOnlyText(platform: ShellPlatform = shellPlatform()): string | undefined {
  return platform === 'windows' ? i18next.t('onboarding:voice.micOnly') : undefined;
}

/** 工作区's path before one is picked: agentd's default folder under the user's home, as each system writes it. */
export function defaultWorkspaceText(platform: ShellPlatform = shellPlatform()): string {
  return platform === 'windows' ? '%USERPROFILE%\\AgenticComplex' : '~/AgenticComplex';
}

/** Windows shows no prompt for notifications: the setting is read, and changed in the system's settings only. */
export function asksForNotifications(platform: ShellPlatform = shellPlatform()): boolean {
  return platform !== 'windows';
}

/** 录屏或共享屏幕时把她藏起来's ⓘ note: capture protection on Windows; on macOS a hide on recording, naming the key that shows her again when one is set. */
export function capHideText(hideKey: string, platform: ShellPlatform = shellPlatform()): string {
  return hideKey && platform === 'mac' ? i18next.t('character:rowTip.capHideKey', { key: hotkeyText(hideKey, platform) }) : i18next.t('character:rowTip.capHide');
}

/** The key the command wheel's help line waits on: Ctrl on Windows, where ⌘ is the Windows key; ⌘ on macOS. */
export function commandKey(platform: ShellPlatform = shellPlatform()): { key: 'Control' | 'Meta'; down: (e: KeyboardEvent) => boolean } {
  return platform === 'windows' ? { key: 'Control', down: (e) => e.ctrlKey } : { key: 'Meta', down: (e) => e.metaKey };
}

/** 约 X GB 显存 on Windows, 约 X GB 内存 on macOS: a component's or model's memory on this machine. */
export function memoryGibText(gib: number): string {
  return i18next.t('settingsGroups:breeze.memory', { gb: gib.toFixed(1) });
}

/** Whether a graphics card here has memory of its own, which moving part of a model to the CPU saves; Apple silicon's is the computer's. */
export function hasCardMemory(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'windows';
}

/** Whether a settings page opens for what she lacked in the collaboration: Windows has none for a grant. Read from the
 *  browser, as the collaboration bar has no `agenticComplex`. */
export function hasSettingsFor(need: BarDoing['need']): boolean {
  return need === 'computer_use' || ((need === 'accessibility' || need === 'input_monitoring') && !navigator.userAgent.includes('Windows'));
}

/** Whether built-in GPT-SoVITS' speaking memory is known here: measured on Windows only. */
export function knowsGsvMemory(platform: ShellPlatform = shellPlatform()): boolean {
  return platform === 'windows';
}
