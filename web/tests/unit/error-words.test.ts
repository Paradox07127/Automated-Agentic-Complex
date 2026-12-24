// The shell's finished sentence reaches the user in every display language, and a raw cause in none.
import { afterEach, expect, it } from 'vitest';
import errors from '../../../protocol/errors/errors.json' with { type: 'json' };
import domain from '../../../protocol/i18n/zh-Hans/domain.json' with { type: 'json' };
import { AgentdCallError } from '../../src/bridge/agentd';
import { failText } from '../../src/pages/character/BreezeVoice';
import { failure } from '../../src/pages/settings/api';
import { canReadAgain, codeText, failureLine, explain, shellReason } from '../../src/domain/errorText';
import { failedOf } from '../../src/domain/replyFailure';
import i18n from '../../src/i18n';

afterEach(() => i18n.changeLanguage('zh-Hans'));

it.each([['en', 'The motion could not be saved'], ['ja', 'モーションを保存できませんでした']] as const)('%s', async (lng, sentence) => {
  await i18n.changeLanguage(lng);
  expect(failureLine({ code: 'failed', detail: sentence })).toBe(sentence);
  expect(explain({ status: 0, code: 'failed', detail: sentence }).text).toBe(sentence);
  expect(shellReason({ code: 'failed', detail: sentence })).toBe(sentence);
  for (const detail of ['EACCES: /Users/someone', '读取失败：/Users/someone']) {
    expect(failureLine({ code: 'made_up', detail })).toContain(i18n.t('domain:errorText.unfinished.any'));
    expect(failureLine({ code: 'made_up', detail })).not.toContain(detail);
    expect(shellReason({ code: 'made_up', detail })).toBe(i18n.t('domain:errorText.unknown'));
    expect(explain({ status: 0, code: 'made_up', detail })).toEqual({ text: i18n.t('domain:errorText.unknown'), code: 'made_up' });
  }
});

it('a reply that failed because the model on this computer is not running says so, with the raw cause apart', () => {
  const f = failedOf({ failure: { code: 'local_model_offline', detail: 'connect ECONNREFUSED' }, error: null });
  expect(f).toEqual({ reason: expect.stringContaining('本机的模型服务没有运行'), code: 'local_model_offline', detail: 'connect ECONNREFUSED' });
});

it('settings and the voice page add what agentd wrote, never the English the shell sends when agentd is gone or the row changed', () => {
  const call = (status: number, code: string, detail: string) => new AgentdCallError(status, code, detail, null, detail);
  for (const e of [call(0, 'offline', 'agentd is unreachable'), call(0, 'timeout', 'agentd did not answer in time'), call(409, 'version_conflict', 'version 3')]) {
    expect(failure(e).text).toBe(explain(e).text);
    expect(failText(e)).toBe(explain(e).text);
  }
  const refused = call(400, 'made_up', '参考音频没有声音');
  expect(failure(refused).text).toContain('参考音频没有声音');
  expect(failText(refused)).toBe('参考音频没有声音');
});

const agentdCall = (status: number, code: string, body: unknown = null) =>
  Object.assign(new Error(code), { name: 'AgentdCallError', status, code, body });

it('one order for every page: agentd gone, its own fault, a conflict, the page’s words, the shared words, the status', () => {
  const own = { invalid_text: 'own words', cancelled: 'own words', internal_error: 'own words' };
  expect(explain(agentdCall(0, 'offline'), own).text).toBe('后台服务未运行');
  expect(explain(agentdCall(500, 'internal_error', { route: 'GET /state' }), own).text).toBe('后台服务处理出错：GET /state');
  expect(explain(agentdCall(409, 'cancelled'), own).text).toBe('已在其他位置更新');
  expect(explain(agentdCall(400, 'invalid_text'), own).text).toBe('own words');
  expect(explain(agentdCall(400, 'invalid_text')).text).toMatch(/^内容为空/);
  expect(explain(agentdCall(404, 'made_up'))).toEqual({ text: '未找到对应记录', code: 'made_up' });
});

it('no code has its words in two tables', () => {
  const shared = new Set(errors.errors.map((e) => e.code));
  expect(Object.keys(domain.errorText.code).filter((c) => shared.has(c))).toEqual([]);
});

it('a request the shell keeps back because config.json does not load says so, with nothing to try again', () => {
  const e = new AgentdCallError(0, 'no_config', '', null, 'no_config');
  const why = codeText('no_config');
  expect(why).toContain('配置文件读取失败');
  expect([explain(e).text, failure(e).text, failText(e), shellReason(e)]).toEqual(Array(4).fill(why));
  expect(canReadAgain(e)).toBe(false);
});
