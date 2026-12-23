import { describe, expect, it } from 'vitest';
import { keyText } from '../../src/bridge/platformText';

describe('platform wording', () => {
  it('keeps the macOS glyphs and spells Ctrl, Alt and Shift on Windows', () => {
    for (const text of ['⌘K', '搜索设置… ⌘F', '输入消息，⌘↩ 发送给 X', '⌘↵', '⇧⏎ 换行']) expect(keyText(text, 'mac')).toBe(text);
    expect(keyText('⌘K', 'windows')).toBe('Ctrl+K');
    expect(keyText('搜索设置… ⌘F', 'windows')).toBe('搜索设置… Ctrl+F');
    expect(keyText('输入消息，⌘↩ 发送给 X', 'windows')).toBe('输入消息，Ctrl+↩ 发送给 X');
    expect(keyText('⇧⌘K', 'windows')).toBe('Shift+Ctrl+K');
  });
});
