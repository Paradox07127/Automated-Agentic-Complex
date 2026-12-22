// ErrorNotice: the shared code table's reason and next step, the next steps as buttons, the code and the layer's detail folded
// under 详情, and neutral words that name the part a code the table lacks came from.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import errors from '../../../protocol/errors/errors.json';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { ErrorNotice } from '../../src/features/error';

const ROW = Object.fromEntries(errors.errors.map((e) => [e.code, e]));
const row = (code: string) => ROW[code]!;

let bridge: AgenticComplexBridge;
beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('ErrorNotice', () => {
  it('says the table reason and next step, with the code and detail under 详情 and the next steps as buttons', async () => {
    const retry = vi.fn();
    const reimport = vi.fn();
    const action = vi.spyOn(bridge.app, 'action').mockResolvedValue();
    render(<ErrorNotice failure={{ code: 'load_failed', detail: 'Step(si): missing clip idle_01' }} onRetry={retry} onReimport={reimport} />);
    const box = screen.getByRole('alert');
    expect(box.textContent).toContain(row('load_failed').user_reason);
    expect(box.textContent).toContain(row('load_failed').user_next);
    expect(box.textContent).not.toContain('load_failed');
    expect(box.textContent).not.toContain('missing clip');
    fireEvent.click(within(box).getByRole('button', { name: /详情/ }));
    expect(box.querySelector('[data-part="code"]')?.textContent).toBe('load_failed');
    expect(box.querySelector('[data-part="raw"]')?.textContent).toBe('Step(si): missing clip idle_01');
    fireEvent.click(within(box).getByRole('button', { name: '重试' }));
    fireEvent.click(within(box).getByRole('button', { name: '重新导入' }));
    expect([retry.mock.calls.length, reimport.mock.calls.length]).toEqual([1, 1]);
    fireEvent.click(within(box).getByRole('button', { name: '打开日志' }));
    fireEvent.click(within(box).getByRole('button', { name: '复制诊断信息' }));
    expect(action.mock.calls.map((c) => c[0])).toEqual(['reveal_logs', 'copy_diagnostics']);
    expect(await within(box).findByText(/已复制/)).toBeTruthy();
  });

  it('a copy the shell cannot do says what every other 复制诊断信息 entry says', async () => {
    vi.spyOn(bridge.app, 'action').mockRejectedValue({ code: 'not_implemented', detail: 'copy_diagnostics' });
    render(<ErrorNotice failure={{ code: 'load_failed' }} inline />);
    fireEvent.click(screen.getByRole('button', { name: /详情/ }));
    fireEvent.click(screen.getByRole('button', { name: '复制诊断信息' }));
    expect((await screen.findByRole('status')).textContent).toBe('当前环境暂不支持复制诊断信息');
  });

  it('names the part a code the table lacks came from, never the renderer by default, and keeps the code under 详情 only', () => {
    render(<ErrorNotice failure={{ code: 'queue_full', detail: 'agentd: queue full' }} component="agentd" />);
    const box = screen.getByRole('alert');
    expect(box.textContent).toContain('后台服务未能完成该操作');
    expect(box.textContent).not.toContain('queue_full');
    fireEvent.click(within(box).getByRole('button', { name: /详情/ }));
    expect(box.querySelector('[data-part="code"]')?.textContent).toBe('queue_full');
    expect(box.textContent).not.toMatch(/角色渲染/);
  });
});
