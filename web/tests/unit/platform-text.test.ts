import { describe, expect, it } from 'vitest';
import i18n from '../../src/i18n';
import { capsOf } from '../../src/pages/settings/groups/Keys';
import { hotkeyText, keyText } from '../../src/bridge/platformText';

describe('platform wording', () => {
  it('keeps the macOS glyphs and spells Ctrl, Alt and Shift on Windows', () => {
    for (const text of ['⌘K', '搜索设置… ⌘F', '输入消息，⌘↩ 发送给 X', '⌘↵', '⇧⏎ 换行']) expect(keyText(text, 'mac')).toBe(text);
    expect(keyText('⌘K', 'windows')).toBe('Ctrl+K');
    expect(keyText('搜索设置… ⌘F', 'windows')).toBe('搜索设置… Ctrl+F');
    expect(keyText('输入消息，⌘↩ 发送给 X', 'windows')).toBe('输入消息，Ctrl+↩ 发送给 X');
    expect(keyText('⇧⌘K', 'windows')).toBe('Shift+Ctrl+K');
  });

  it('names the key on the right in the display language, as one cap', async () => {
    for (const [lng, mac, windows] of [['zh-Hans', '右⌥', '右Ctrl'], ['ja', '右⌥', '右Ctrl'], ['en', 'Right ⌥', 'Right Ctrl']] as const) {
      await i18n.changeLanguage(lng);
      expect(capsOf(hotkeyText('右⌥', 'mac'))).toEqual([mac]);
      expect(capsOf(hotkeyText('右⌃', 'windows'))).toEqual([windows]);
    }
    await i18n.changeLanguage('zh-Hans');
  });
});
