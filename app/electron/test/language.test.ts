// 界面语言 in the shell: what `ui_language` resolves to, the settings rows and menus in each language, and what a save of it does.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import errors from '../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureTable } from '../../../protocol/errors/errors.generated.ts';
import { failureReason } from '../src/common/agentd.ts';
import { i18n, tKey } from '../src/common/i18n.ts';
import { systemLanguage, UI_LANGUAGES, uiLanguage } from '../src/common/language.ts';
import { MENU_STATE_DEFAULTS } from '../src/common/menus.ts';
import { planSave, schema } from '../src/common/settings.ts';
import { appMenu } from '../src/main/menus/app.ts';
import type { MenuItem } from '../src/main/menus/items.ts';
import { trayMenu } from '../src/main/menus/tray.ts';
import { ControlError } from '../src/common/computer-control.ts';
import { PageSession, type StreamEvent } from '../src/common/page.ts';
import { unmaskedDeep } from '../src/common/masks.ts';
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
  assert.deepEqual((ui.options as { label: string }[]).map((o) => o.label), ['System', '简体中文', 'English', '日本語']);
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

test('a failure code reads in the display language, every code of the table in each language', async (t) => {
  t.after(() => i18n.changeLanguage('zh-Hans'));
  assert.equal(failureReason('host_exit'), '角色渲染程序意外退出');
  await i18n.changeLanguage('en');
  assert.equal(failureReason('host_exit'), 'The Operator renderer quit unexpectedly');
  assert.equal(failureReason('bundle_mismatch', 'load_failed'), failureReason('load_failed'));
  for (const lng of UI_LANGUAGES) {
    await i18n.changeLanguage(lng);
    for (const { code } of (errors as FailureTable).errors) {
      for (const part of ['reason', 'next']) {
        const text = tKey(`errors:${code}.${part}`);
        assert.ok(text !== '' && text !== `${code}.${part}`, `${lng} ${code}.${part}`);
      }
    }
  }
});

test('a saved 界面语言 relabels the shell and goes to agentd', () => {
  assert.deepEqual(planSave({}, null, { ui_language: 'ja' }).effects, [{ kind: 'agentdLive', keys: ['ui_language'] }, { kind: 'language' }]);
});

test('a desktop tool refusal reads Chinese to the agent and the display language on the panel', async (t) => {
  t.after(() => i18n.changeLanguage('zh-Hans'));
  await i18n.changeLanguage('en');
  const e = new ControlError('disabled', 'actOff');
  assert.equal(e.message, '电脑操作没有打开，不能替你操作：请在「设置 › 功能」中打开「电脑操作」');
  assert.equal(e.shown(), 'Computer Control is off, so nothing can be done for you. Turn on Computer Control in Settings › Features');
  await i18n.changeLanguage('ja');
  assert.equal(new ControlError('disabled', 'actOff').shown(), 'PC操作がオフのため代わりに操作できません。「設定 › 機能」で「PC操作」をオンにしてください');
});

test('redaction markers in agentd replies and pushed events read in the display language; zh-Hans keeps the data', async (t) => {
  t.after(() => i18n.changeLanguage('zh-Hans'));
  const body = { reply: '号码是 [已遮蔽:电话]，邮箱 [已遮蔽:邮箱]', rows: [{ text: 'token=[凭据已遮蔽]' }], n: 3 };
  assert.deepEqual(unmaskedDeep(body), body);
  const pushed: (StreamEvent | null)[] = [];
  const page = new PageSession((_id, _stream, _kind, payload) => pushed.push(payload));
  let emit: (e: StreamEvent) => void = () => {};
  page.subscribe(0, 'feed', 1, { subscribe: (onEvent) => ((emit = onEvent), () => {}) });
  await i18n.changeLanguage('en');
  assert.deepEqual(unmaskedDeep(body), { reply: '号码是 [hidden: phone]，邮箱 [hidden: email]', rows: [{ text: 'token=[hidden: credential]' }], n: 3 });
  // agentd's JSON escapes non-ASCII text; the event is read as JSON, not as its raw text.
  emit({ event: 'line', id: '7', data: JSON.stringify({ text: '[已遮蔽:密钥]' }).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) });
  assert.deepEqual(JSON.parse(pushed[0]!.data), { text: '[hidden: key]' });
  await i18n.changeLanguage('ja');
  assert.equal((unmaskedDeep('[已遮蔽:银行卡]') as string), '[非表示:カード番号]');
});
