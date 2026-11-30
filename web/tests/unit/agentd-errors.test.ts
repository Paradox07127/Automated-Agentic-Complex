// A handler that fails inside agentd answers 500 internal_error: the page says which call failed, never「后台已断开」.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { AgentdCallError } from '../../src/bridge/agentd';
import { codeText, failureText } from '../../src/domain/errorText';
import { failure as characterFailure } from '../../src/pages/character/api';
import { reasonOf as chatReason } from '../../src/pages/chat/reasons';
import { reasonOf as diagReason } from '../../src/pages/diag/reason';
import { errorText as memoryText } from '../../src/pages/memory/errors';
import { errorText as observeText } from '../../src/pages/observe/data';
import { errText as overviewText } from '../../src/pages/overview/errors';
import { failure as settingsFailure } from '../../src/pages/settings/api';
import { failMessage as tasksText } from '../../src/pages/tasks/actions';
import { look } from '../../src/shell/desktopOps';
import { toast } from '../../src/shell/toast';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));
beforeEach(() => vi.mocked(toast).mockClear());

const ROUTE = 'GET /task-understanding';
const fault = () => new AgentdCallError(500, 'internal_error', undefined, { error: 'internal_error', route: ROUTE }, 'internal_error');
const bare = (status: number) => new AgentdCallError(status, `http_${status}`, undefined, null, `HTTP ${status}`);

describe('agentd 5xx is a fault, not a disconnect', () => {
  it('the shared sentence names the route agentd reports', () => {
    expect(failureText(fault())).toEqual({ text: `后台服务处理出错：${ROUTE}`, code: null });
    expect(failureText({ status: 502, code: 'http_502' }).text).toBe('后台服务处理出错（502）');
  });

  it('every page reason says 后台出错 with the route', () => {
    const texts = [
      characterFailure(fault()).text,
      chatReason(fault()),
      diagReason(fault()),
      memoryText(fault()),
      observeText(fault()),
      overviewText(fault()),
      settingsFailure(fault()).text,
      tasksText(fault()),
    ];
    for (const text of texts) expect(text).toBe(`后台服务处理出错：${ROUTE}`);
    expect(characterFailure(fault()).kind).toBe('other');
    expect(diagReason(bare(500))).toBe('后台服务处理出错（500）');
  });

  it('a 5xx with its own code keeps that code’s sentence', () => {
    expect(characterFailure(new AgentdCallError(503, 'no_tasks', undefined, null, 'no_tasks')).text).not.toContain('后台出错');
    expect(failureText({ status: 503, code: 'resetting' }).text).toBe('后台服务正在重置，请稍后重试');
  });

  it('屏幕识读 names POST /look when agentd failed on it', async () => {
    vi.spyOn(getBridge().app, 'look').mockRejectedValueOnce({ code: 'failed', detail: 'POST /look status 500 internal_error' });
    await look();
    expect(vi.mocked(toast).mock.calls.map((c) => c[0])).toEqual(['屏幕识读未完成：后台服务处理出错：POST /look']);
  });
});

describe('a character switch in progress', () => {
  const switching = () => new AgentdCallError(409, 'switching', undefined, { error: 'switching' }, 'switching');

  it('says so on every page instead of 已在别处更新', () => {
    expect(failureText({ status: 409, code: 'switching' }).text).toBe('另一次角色切换还没有完成，等当前切换结束后再试');
    const texts = [memoryText(switching()), overviewText(switching()), settingsFailure(switching()).text, tasksText(switching())];
    for (const text of texts) expect(text).toBe('另一次角色切换还没有完成，等当前切换结束后再试');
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

  it('task_hypothesis_changed has its own sentence', () => {
    expect(codeText('task_hypothesis_changed')).not.toBeNull();
    expect(memoryText(refused('task_hypothesis_changed'))).toBe(codeText('task_hypothesis_changed'));
    expect(observeText(refused('task_hypothesis_changed'))).toBe(codeText('task_hypothesis_changed'));
  });

  it('a 409 code nobody mapped is not someone else\'s change', () => {
    expect(failureText({ status: 409, code: 'focus_running' }).text).not.toContain('已在其他位置更新');
    for (const text of everyPage(refused('focus_running'))) expect(text).not.toMatch(/已在(其他位置|别处)更新/);
  });

  it('every conflict code says 已在其他位置更新 on every page', () => {
    for (const code of ['version_conflict', 'revision_conflict', 'cascade_changed', 'continuation_changed', 'stale_line', 'stale_generation']) {
      for (const text of everyPage(refused(code))) expect([code, text]).toEqual([code, '已在其他位置更新']);
    }
  });
});

describe('codes a new user meets first', () => {
  it('pi_connection_missing and no_character say what to do, not the fallback', () => {
    expect(codeText('pi_connection_missing')).not.toBeNull();
    expect(codeText('pi_connection_missing')).toContain('设置 › 内核');
    expect(codeText('pi_connection_missing')).toContain('API Key');
    expect(codeText('no_character')).not.toBeNull();
    expect(codeText('no_character')).toContain('当前角色库为空');
    expect(codeText('no_character')).toContain('导入角色');
  });
});

describe('output_truncated', () => {
  it('names the output limit and what to do', () => {
    expect(codeText('output_truncated')).toBe('回复长度超出模型输出上限已被截断，请分段生成或更换输出上限更高的模型');
  });
});
