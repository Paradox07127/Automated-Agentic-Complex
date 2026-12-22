import { describe, expect, it } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge';
import '../../src/i18n';
import { statusCells } from '../../src/surfaces/desktop/cmd/console/model';

// The console's status row: 后台, 角色 and 语音, and 助手 only while the platform helper is in trouble, as the shell writes its state.

const running = { state: 'running', pid: 1, backoff: null };
const RT = { processes: { agentd: running, avatar: running }, tts: { state: 'ready', reason: null, retry_after_s: null } } as unknown as RuntimeSnapshot;
const helper = (state: string) => statusCells(RT, { state, pid: null, backoff: null } as never, false, false).slice(3).map((c) => [c.name, c.tone, c.label]);

describe('statusCells', () => {
  it('adds 系统联动 for a helper that failed or whose port is taken, and leaves it off while it runs', () => {
    expect(helper('failed(crash)')).toEqual([['系统联动', 'failed', '读取窗口、快捷键和跳转会话暂不可用，请重启应用']]);
    expect(helper('portInUse')).toEqual([['系统联动', 'failed', '另一个程序占用了它需要的端口，正在自动重试；一直不恢复请退出那个程序或重启电脑']]);
    expect(helper('running')).toEqual([]);
  });
});
