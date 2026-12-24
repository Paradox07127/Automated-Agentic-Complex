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

  it('writes a hot key name in the display language, a key on the right as one cap', async () => {
    for (const [lng, mac, windows, windowsAlt] of [['zh-Hans', '右⌥', '右Ctrl', '右Alt'], ['ja', '右⌥', '右Ctrl', '右Alt'], ['en', 'Right ⌥', 'Right Ctrl', 'Right Alt']] as const) {
      await i18n.changeLanguage(lng);
      expect(capsOf(hotkeyText('right_option', 'mac'))).toEqual([mac]);
      expect(capsOf(hotkeyText('right_control', 'windows'))).toEqual([windows]);
      expect(capsOf(hotkeyText('right_option', 'windows'))).toEqual([windowsAlt]);
      for (const [name, onMac, onWindows] of [['control+option+space', '⌃⌥Space', 'Ctrl+Alt+Space'], ['control+option+shift+command+h', '⌃⌥⇧⌘H', 'Ctrl+Alt+Shift+Win+H'],
        ['f12', 'F12', 'F12'], ['control+2', '⌃2', 'Ctrl+2']] as const) {
        expect([hotkeyText(name, 'mac'), hotkeyText(name, 'windows')]).toEqual([onMac, onWindows]);
      }
    }
    await i18n.changeLanguage('zh-Hans');
  });
});

/** Only ever shown on the other system, or naming both on purpose. */
const MAC_ONLY = /^(settings:perms\.(accessibility|automation)|settings:controls\.voiceNeedsMacos|appMain:permissions\.usage)/;
const WINDOWS_ONLY = /^(appMain:jump\.foregroundRefused|settingsItems:messages\.noGlass|settingsGroups:keys\.invalidWinKey|features:character\.motionImport\.music_decoder)/;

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
