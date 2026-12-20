import assert from 'node:assert/strict';
import { test } from 'node:test';
import errors from '../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureTable } from '../../../protocol/errors/errors.generated.ts';
import { failureReason } from '../src/common/agentd.ts';
import enAppMain from '../../../protocol/i18n/en/appMain.json' with { type: 'json' };
import { i18n, setCharacterGender, tKey } from '../src/common/i18n.ts';
import type { MenuItem } from '../src/main/menus/items.ts';
import { PageSession, type StreamEvent } from '../src/common/page.ts';
import { unmaskedDeep } from '../src/common/masks.ts';
import { systemLanguage, UI_LANGUAGES, uiLanguage } from '../../../protocol/i18n/language.mts';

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

test('the shell says 她 / 他 / 角色 of the current character in zh-Hans, and its English words in English', async (t) => {
  t.after(async () => {
    setCharacterGender(undefined);
    await i18n.changeLanguage('zh-Hans');
  });
  setCharacterGender('female');
  assert.equal(i18n.t('appMain:link.dragged'), '她正在被拖动');
  setCharacterGender('male');
  assert.equal(i18n.t('appMain:link.dragged'), '他正在被拖动');
  setCharacterGender(undefined);
  assert.equal(i18n.t('appMain:link.dragged'), '角色正在被拖动');
  setCharacterGender('female');
  await i18n.changeLanguage('en');
  assert.equal(i18n.t('appMain:link.dragged'), enAppMain.link.dragged);
  await i18n.changeLanguage('zh-Hans');
  assert.equal(i18n.t('appMain:link.dragged'), '她正在被拖动');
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
