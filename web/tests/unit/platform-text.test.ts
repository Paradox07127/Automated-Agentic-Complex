import { describe, expect, it } from 'vitest';
import { keyText, listHintText, shortDir } from '../../src/bridge/platformText';
import { helperLacks, rowShown } from '../../src/pages/settings/registry';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import type { PluginState } from '../../src/shell/plugins';

describe('platform wording', () => {
  it('shortens a logs folder to %LOCALAPPDATA% on Windows and to ~ on macOS', () => {
    expect(shortDir('C:\\Users\\u\\AppData\\Local\\AgenticComplex\\logs', 'windows')).toBe('%LOCALAPPDATA%\\AgenticComplex\\logs');
    expect(shortDir('/Users/u/Library/Logs/Agentic Complex', 'mac')).toBe('~/Library/Logs/Agentic Complex');
  });

  it('keeps the macOS glyphs and spells Ctrl, Alt and Shift on Windows', () => {
    for (const text of ['⌘K', '搜索设置… ⌘F', '输入消息，⌘↩ 发送给 X', '⌘↵', '⇧⏎ 换行']) expect(keyText(text, 'mac')).toBe(text);
    expect(keyText('⌘K', 'windows')).toBe('Ctrl+K');
    expect(keyText('搜索设置… ⌘F', 'windows')).toBe('搜索设置… Ctrl+F');
    expect(keyText('输入消息，⌘↩ 发送给 X', 'windows')).toBe('输入消息，Ctrl+↩ 发送给 X');
    expect(keyText('⇧⌘K', 'windows')).toBe('Shift+Ctrl+K');
  });

  it('gives the exclusion lists an exe name as the App ID example on Windows and a bundle id on macOS', () => {
    expect(listHintText('bundle_ids', 'windows')).toMatch(/\b\w+\.exe\b/);
    expect(listHintText('bundle_ids', 'mac')).toContain('com.tencent.xinWeChat');
    expect(listHintText('domains', 'windows')).toBe(listHintText('domains', 'mac'));
  });
});

describe('settings rows by the helper\'s ops', () => {
  const plugins = Object.fromEntries(PLUGINS.map((p) => [p.id, true])) as PluginState;
  const ROWS = ['hk_ptt', 'wintext', 'typing', 'actions', 'hk_sel'];

  it('keeps each row whose ops are missing, and finds it lacking', () => {
    const none = { helperPushToTalk: false, helperWindowText: false, helperTypedText: false, helperActionTimeline: false, helperSelectedText: false };
    expect(ROWS.filter((id) => rowShown(id, plugins, true))).toEqual(ROWS);
    expect(ROWS.filter((id) => helperLacks(id, none))).toEqual(ROWS);
    expect(helperLacks('hk_quick', none)).toBe(false);
  });
});
