// The shell's finished sentence reaches the user in every display language, and a raw cause in none.
import { afterEach, expect, it } from 'vitest';
import { failureLine, failureText, shellReason } from '../../src/domain/errorText';
import { failedOf } from '../../src/domain/replyFailure';
import i18n from '../../src/i18n';

afterEach(() => i18n.changeLanguage('zh-Hans'));

it.each([['en', 'The motion could not be saved'], ['ja', 'モーションを保存できませんでした']] as const)('%s', async (lng, sentence) => {
  await i18n.changeLanguage(lng);
  expect(failureLine({ code: 'failed', detail: sentence })).toBe(sentence);
  expect(failureText({ status: 0, code: 'failed', detail: sentence }).text).toBe(sentence);
  expect(shellReason({ code: 'failed', detail: sentence })).toBe(sentence);
  for (const detail of ['EACCES: /Users/someone', '读取失败：/Users/someone']) {
    expect(failureLine({ code: 'made_up', detail })).toContain(i18n.t('domain:errorText.unfinished.any'));
    expect(failureLine({ code: 'made_up', detail })).not.toContain(detail);
    expect(shellReason({ code: 'made_up', detail })).toBe(i18n.t('domain:errorText.unfinished.any'));
    expect(failureText({ status: 0, code: 'made_up', detail })).toEqual({ text: i18n.t('domain:errorText.byStatus.notSent'), code: 'made_up' });
  }
});

it('a reply that failed because the model on this computer is not running says so, with the raw cause apart', () => {
  const f = failedOf({ failure: { code: 'local_model_offline', detail: 'connect ECONNREFUSED' }, error: null });
  expect(f).toEqual({ reason: expect.stringContaining('本机的模型服务没有运行'), code: 'local_model_offline', detail: 'connect ECONNREFUSED' });
});
