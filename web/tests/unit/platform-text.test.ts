// Key and Finder wording on each shell, and the settings rows the platform helper's ops decide.
import { describe, expect, it } from 'vitest';
import {
  capHideText, defaultWorkspaceText, hasDesktopShortcut, hotkeyInvalidText, hotkeyText, inputSwitchClashText, keyText, loginOnText, pttDescText,
  reduceMotionInfoText, revealText, shortDir, winBgInfoText,
} from '../../src/bridge/platformText';
import { helperLacks, rowShown } from '../../src/pages/settings/registry';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import type { PluginState } from '../../src/shell/plugins';

describe('platform wording', () => {
  it('keeps the macOS glyphs and spells Ctrl, Alt and Shift on Windows', () => {
    for (const text of ['⌘K', '搜索设置… ⌘F', '输入消息，⌘↩ 发送给 X', '⌘↵', '⇧⏎ 换行']) expect(keyText(text, 'mac')).toBe(text);
    expect(keyText('⌘K', 'windows')).toBe('Ctrl+K');
    expect(keyText('搜索设置… ⌘F', 'windows')).toBe('搜索设置… Ctrl+F');
    expect(keyText('输入消息，⌘↩ 发送给 X', 'windows')).toBe('输入消息，Ctrl+↩ 发送给 X');
    expect(keyText('⇧⌘K', 'windows')).toBe('Shift+Ctrl+K');
  });

  it('names a hot key\'s ⌘ the Windows key and leaves a lone cap without +', () => {
    for (const caps of ['⌃⌥L', '右⌥', '⌃Space', '⇧⌘K']) expect(hotkeyText(caps, 'mac')).toBe(caps);
    expect(hotkeyText('⌃⌥L', 'windows')).toBe('Ctrl+Alt+L');
    expect(hotkeyText('⌃Space', 'windows')).toBe('Ctrl+Space');
    expect(hotkeyText('右⌥', 'windows')).toBe('右Alt');
    expect(hotkeyText('⇧⌘K', 'windows')).toBe('Shift+Win+K');
    expect(hotkeyText('要带 ⌃、⌥ 或 ⌘', 'windows')).toBe('要带 Ctrl、Alt 或 Win');
    expect(hotkeyText('只有这一项可以单用右 ⌥', 'windows')).toBe('只有这一项可以单用右 Alt');
  });

  it('shows in 资源管理器 on Windows and in Finder on macOS', () => {
    expect(revealText('在 Finder 中显示', 'mac')).toBe('在 Finder 中显示');
    expect(revealText('在 Finder 中显示', 'windows')).toBe('在资源管理器中显示');
    expect(revealText('已在 Finder 中显示：a.txt', 'windows')).toBe('已在资源管理器中显示：a.txt');
  });

  it('shortens a logs folder to %LOCALAPPDATA% on Windows and to ~ on macOS', () => {
    expect(shortDir('C:\\Users\\u\\AppData\\Local\\AgenticComplex\\logs', 'windows')).toBe('%LOCALAPPDATA%\\AgenticComplex\\logs');
    expect(shortDir('/Users/u/Library/Logs/Agentic Complex', 'mac')).toBe('~/Library/Logs/Agentic Complex');
  });

  it('writes the default workspace in each system\'s home notation and offers the desktop shortcut on Windows only', () => {
    expect(defaultWorkspaceText('mac')).toBe('~/AgenticComplex');
    expect(defaultWorkspaceText('windows')).toBe('%USERPROFILE%\\AgenticComplex');
    expect(hasDesktopShortcut('mac')).toBe(false);
    expect(hasDesktopShortcut('windows')).toBe(true);
  });

  it('picks 通用\'s per-system notes', () => {
    expect(capHideText('⌃⌥H', 'mac')).toBe('检测到屏幕录制或共享时自动隐藏一次，按 ⌃⌥H 重新显示');
    expect(capHideText('', 'mac')).toBe('检测到屏幕录制或共享时自动隐藏一次');
    expect(capHideText('⌃⌥H', 'windows')).toContain('启用渲染器屏幕采集保护');
    expect(winBgInfoText('mac')).toContain('降低透明度');
    expect(winBgInfoText('windows')).toContain('透明效果');
    expect(reduceMotionInfoText('mac')).toContain('减弱动态效果');
    expect(reduceMotionInfoText('windows')).toContain('动画效果');
    expect(loginOnText('mac')).toBe('已在系统「登录项」中允许自启');
    expect(loginOnText('windows')).toBe('已在系统「启动应用」中启用开机自启');
  });

  it('picks 按键\'s per-system messages', () => {
    expect(hotkeyInvalidText('⌃⌥P', 'mac')).toBe('⌃⌥P 不能用作快捷键：须包含 ⌃、⌥ 或 ⌘，或使用 F1–F12');
    expect(hotkeyInvalidText('⌃⌥P', 'windows')).toBe('Ctrl+Alt+P 不能用作快捷键：须包含 Ctrl 或 Alt，或使用 F1–F12');
    expect(pttDescText('mac')).toBe('仅此项支持单独使用右 ⌥');
    expect(pttDescText('windows')).toBe('仅此项支持单独使用右 Ctrl（或右 Alt）');
    expect(inputSwitchClashText('mac')).toBe('和 macOS「切换输入法」冲突');
    expect(inputSwitchClashText('windows')).toBe('和系统「切换输入法」冲突');
  });
});

describe('settings rows by the helper\'s ops', () => {
  const plugins = Object.fromEntries(PLUGINS.map((p) => [p.id, true])) as PluginState;
  const all = { helperPushToTalk: true, helperWindowText: true, helperTypedText: true, helperActionTimeline: true, helperSelectedText: true };
  const ROWS = ['hk_ptt', 'wintext', 'typing', 'actions', 'hk_sel'];

  it('shows every row and finds none lacking when the helper has every op', () => {
    for (const id of [...ROWS, 'web', 'hk_quick']) expect(rowShown(id, plugins, false), id).toBe(true);
    expect(ROWS.filter((id) => helperLacks(id, all))).toEqual([]);
  });

  it('finds 窗口文字 and 屏幕理解粒度 lacking when the helper has no ax.window_text, and only them', () => {
    const caps = { ...all, helperWindowText: false };
    expect(ROWS.filter((id) => helperLacks(id, caps))).toEqual(['wintext']);
  });

  it('keeps each row whose ops are missing, and finds it lacking', () => {
    const none = { helperPushToTalk: false, helperWindowText: false, helperTypedText: false, helperActionTimeline: false, helperSelectedText: false };
    expect(ROWS.filter((id) => rowShown(id, plugins, true))).toEqual(ROWS);
    expect(ROWS.filter((id) => helperLacks(id, none))).toEqual(ROWS);
    expect(helperLacks('hk_quick', none)).toBe(false);
  });
});
