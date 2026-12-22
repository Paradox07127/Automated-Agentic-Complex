// A handler that fails inside agentd answers 500 internal_error: the page says which call failed, never「后台服务未运行」.
import { describe, expect, it } from 'vitest';
import { AgentdCallError } from '../../src/bridge/agentd';
import { codeText, failureLine, failureText } from '../../src/domain/errorText';
import { failure as characterFailure } from '../../src/pages/character/api';
import { reasonOf as chatReason } from '../../src/pages/chat/reasons';
import { errorText as memoryText } from '../../src/pages/memory/errors';
import { errorText as observeText } from '../../src/pages/observe/data';
import { errText as overviewText } from '../../src/features/error';
import { failure as settingsFailure } from '../../src/pages/settings/api';
import { failMessage as tasksText } from '../../src/pages/tasks/actions';

const ROUTE = 'GET /task-understanding';
const fault = () => new AgentdCallError(500, 'internal_error', undefined, { error: 'internal_error', route: ROUTE }, 'internal_error');

describe('agentd 5xx is a fault, not a disconnect', () => {
  it('the shared sentence names the route agentd reports', () => {
    expect(failureText(fault())).toEqual({ text: `后台服务处理出错：${ROUTE}`, code: null });
    expect(failureText({ status: 502, code: 'http_502' }).text).toBe('后台服务处理出错（502）');
  });
});

describe('409 reads as a conflict only for the conflict codes', () => {
  const refused = (code: string) => new AgentdCallError(409, code, undefined, { error: code }, code);
  const everyPage = (e: AgentdCallError) =>
    [characterFailure(e).text, chatReason(e), memoryText(e), observeText(e), overviewText(e), settingsFailure(e).text, tasksText(e)];

  it('no_character (an empty library, e.g. 设置 › 语音 › 测试) says to import a character on every page', () => {
    for (const text of everyPage(refused('no_character'))) expect(text).toBe(codeText('no_character'));
    expect(characterFailure(refused('no_character')).kind).toBe('other');
    expect(settingsFailure(refused('no_character')).conflict).toBe(false);
  });

  it('busy (another run holds what the call needs) is not someone else\'s change', () => {
    for (const text of everyPage(refused('busy'))) expect(text).not.toMatch(/已在(其他位置|别处)更新/);
    expect(settingsFailure(refused('busy')).conflict).toBe(false);
  });

  it('a 409 code nobody mapped is not someone else\'s change', () => {
    expect(failureText({ status: 409, code: 'focus_running' }).text).not.toContain('已在其他位置更新');
    for (const text of everyPage(refused('focus_running'))) expect(text).not.toMatch(/已在(其他位置|别处)更新/);
  });
});

describe('a request the bridge did not send', () => {
  it('a native confirm the user cancelled says it was not confirmed, not that the app blocked it', () => {
    const cancelled = new AgentdCallError(0, 'declined', 'POST /approvals/a1/decision', null, 'declined');
    expect(tasksText(cancelled)).toMatch(/^未确认，请求未发送/);
    expect(tasksText(cancelled)).not.toMatch(/拦下|重启应用|诊断/);
    expect(codeText('route_class')).toContain('请求被应用拦下');
  });
});

describe('a model connection test', () => {
  it('says a model that cannot use tools leaves her only chat, and where to change it', () => {
    const e = new AgentdCallError(400, 'model_no_tools', undefined, { error: 'model_no_tools' }, 'model_no_tools');
    expect(settingsFailure(e).text).toMatch(/^这个模型不能用工具：.+只能聊天，去 AI 引擎换一个模型$/);
  });
});

describe('codes a new user meets first', () => {
  it('pi_connection_missing and no_character say what to do, not the fallback', () => {
    expect(codeText('pi_connection_missing')).not.toBeNull();
    expect(codeText('pi_connection_missing')).toContain('设置 › AI 引擎');
    expect(codeText('pi_connection_missing')).toContain('API Key');
    expect(codeText('no_character')).not.toBeNull();
    expect(codeText('no_character')).toContain('当前角色库为空');
    expect(codeText('no_character')).toContain('导入角色');
  });
});

describe('a code in the shared failure table', () => {
  it('reads the same on a page that calls agentd and on a page that shows a turn failure', () => {
    for (const code of ['auth_expired', 'quota_exhausted', 'rate_limited', 'network', 'timeout', 'refusal', 'tool_failed', 'no_llm']) {
      expect(codeText(code)).toBe(failureLine({ code }));
    }
  });
});
