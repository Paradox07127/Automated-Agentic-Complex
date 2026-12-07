// 界面语言 in the shell: what `ui_language` resolves to, the settings rows and menus in each language, and what a save of it does.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { i18n } from '../src/common/i18n.ts';
import { systemLanguage, UI_LANGUAGES, uiLanguage } from '../src/common/language.ts';
import { MENU_STATE_DEFAULTS } from '../src/common/menus.ts';
import { planSave, schema } from '../src/common/settings.ts';
import { appMenu } from '../src/main/menus/app.ts';
import type { MenuItem } from '../src/main/menus/items.ts';
import { trayMenu } from '../src/main/menus/tray.ts';
import { PLUGIN_IDS, type Plugins } from '../src/common/plugins.ts';

const deepTitles = (menu: MenuItem[]): string[] =>
  menu.flatMap((i) => (i.type === 'separator' ? [] : [i.label!, ...deepTitles((i.submenu as MenuItem[] | undefined) ?? [])]));

test('跟随系统 takes the first system language the app has, any Chinese as zh-Hans, else English; a picked language wins', () => {
  assert.equal(systemLanguage(['ja-JP', 'en-US']), 'ja');
  assert.equal(systemLanguage(['fr-FR', 'zh-Hant-TW', 'en-GB']), 'zh-Hans');
  assert.equal(systemLanguage(['en_GB']), 'en');
  assert.equal(systemLanguage(['fr-FR', 'ko-KR']), 'en');
  assert.equal(systemLanguage([]), 'en');
  assert.equal(uiLanguage('system', ['ja-JP']), 'ja');
  assert.equal(uiLanguage(undefined, ['zh-CN']), 'zh-Hans');
  assert.equal(uiLanguage('en', ['zh-CN']), 'en');
  assert.equal(uiLanguage('fr', ['ja-JP']), 'ja');
});

test('every settings row and option has its words in each language', async (t) => {
  t.after(() => i18n.changeLanguage('zh-Hans'));
  const zh = schema();
  for (const lng of UI_LANGUAGES) {
    await i18n.changeLanguage(lng);
    for (const row of schema()) {
      const label = String(row.label);
      assert.ok(label !== '' && !label.includes('settingsItems:') && !label.includes('plugins:'), `${lng} ${row.id}: ${label}`);
      for (const o of (row.options ?? []) as { value: string; label: string }[]) {
        assert.ok(o.label !== '' && !o.label.includes('settingsItems:'), `${lng} ${row.id}.${o.value}: ${o.label}`);
      }
    }
  }
  await i18n.changeLanguage('en');
  const en = schema();
  const ui = en.find((r) => r.id === 'uiLang')!;
  assert.deepEqual([ui.group, ui.label, ui.default], ['general', 'Display Language', 'system']);
  assert.deepEqual((ui.options as { label: string }[]).map((o) => o.label), ['Match System', '简体中文', 'English', '日本語']);
  assert.equal(en.find((r) => r.id === 'plugins.screen_reading')!.label, 'Read My Screen');
  assert.equal(zh.find((r) => r.id === 'plugins.screen_reading')!.label, '屏幕识读');
});

test('the tray and app menus are worded in the language set when they are built', async (t) => {
  t.after(() => i18n.changeLanguage('zh-Hans'));
  const ports = { openMain: () => {}, quit: () => {}, log: () => {} };
  const plugins = Object.fromEntries(PLUGIN_IDS.map((id) => [id, true])) as Plugins;
  const state = { ...MENU_STATE_DEFAULTS, characters: [{ id: 'aster', name: '示例甲' }], currentCharacter: 'aster' };
  const words = () => [...deepTitles(trayMenu(state, ports)), ...deepTitles(appMenu(ports, plugins))];
  assert.ok(words().includes('切换角色'));
  await i18n.changeLanguage('en');
  assert.ok(['Open Home', 'Switch Operator', 'Do Not Disturb', 'Daily Report', 'Quit Agentic Complex'].every((w) => words().includes(w)));
  await i18n.changeLanguage('ja');
  assert.ok(['ホームを開く', 'オペレーター切り替え', 'サイレント', '日報'].every((w) => words().includes(w)));
  assert.equal(trayMenu({ ...state, configError: 'x' }, ports)[0]!.label, '設定エラー：x');
});

test('a saved 界面语言 relabels the shell and goes to agentd', () => {
  assert.deepEqual(planSave({}, null, { ui_language: 'ja' }).effects, [{ kind: 'agentdLive', keys: ['ui_language'] }, { kind: 'language' }]);
});
