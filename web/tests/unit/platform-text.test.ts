import { describe, expect, it } from 'vitest';
import i18n from '../../src/i18n';
import { capsOf } from '../../src/pages/settings/groups/Keys';
import { hotkeyText, keyText } from '../../src/bridge/platformText';
import { forWindows } from '../../../protocol/i18n/language.mts';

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

/** Only ever shown on the other system, or naming both on purpose. */
const MAC_ONLY = /^(settings:perms\.(accessibility|automation)|settings:controls\.voiceNeedsMacos|appMain:permissions\.usage)/;
const WINDOWS_ONLY = /^(appMain:jump\.foregroundRefused|settingsItems:messages\.noGlass|settingsGroups:keys\.invalidWinKey)/;

it('no text shown on one system names the other', () => {
  const tables = import.meta.glob<Parameters<typeof forWindows>[0]>('../../../protocol/i18n/*/*.json', { eager: true, import: 'default' });
  const naming = (words: RegExp, skip: RegExp, shown: (t: Parameters<typeof forWindows>[0]) => Parameters<typeof forWindows>[0]) =>
    Object.entries(tables).flatMap(([path, table]) => {
      const [, lng, ns] = /([^/]+)\/([^/]+)\.json$/.exec(path)!;
      const walk = (t: Parameters<typeof forWindows>[0], at: string): string[] => Object.entries(t).flatMap(([k, v]) =>
        typeof v !== 'string' ? walk(v, `${at}${k}.`) : words.test(v) && !k.endsWith('Windows') && !skip.test(at + k) ? [`${lng} ${at}${k}: ${v}`] : []);
      return walk(shown(table), `${ns}:`);
    });
  expect(naming(/macOS|Finder|\bMac\b/, MAC_ONLY, forWindows)).toEqual([]);
  expect(naming(/Windows (?!11)|资源管理器|エクスプローラー|File Explorer/, WINDOWS_ONLY, (t) => t)).toEqual([]);
});
