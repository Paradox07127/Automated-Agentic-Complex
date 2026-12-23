import assert from 'node:assert/strict';
import { test } from 'node:test';
import { i18n, setCharacterGender } from '../src/common/i18n.ts';
import { uiLanguage } from '../../../protocol/i18n/language.mts';

test('跟随系统 takes the first system language the app has, any Chinese as zh-Hans, else English; a picked language wins', () => {
  for (const [saved, system, shown] of [['system', ['ja-JP', 'en-US'], 'ja'], [undefined, ['fr-FR', 'zh-Hant-TW'], 'zh-Hans'],
    ['system', ['ko-KR'], 'en'], ['en', ['zh-CN'], 'en']] as const) assert.equal(uiLanguage(saved, [...system]), shown);
});

test('the shell says 她, 他 or 角色 of the current character, again after a change of language', async () => {
  setCharacterGender('female');
  await i18n.changeLanguage('en');
  await i18n.changeLanguage('zh-Hans');
  assert.equal(i18n.t('appMain:link.dragged'), '她正在被拖动');
  setCharacterGender('male');
  assert.equal(i18n.t('appMain:link.dragged'), '他正在被拖动');
  setCharacterGender(undefined);
  assert.equal(i18n.t('appMain:link.dragged'), '角色正在被拖动');
});
