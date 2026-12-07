// The fix card: a code's reason, next step and fix buttons from protocol/errors/errors.json; nav buttons jump, op buttons
// call the bridge method the page that owns them calls and toast the outcome.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import errors from '../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureTable } from '../../../protocol/errors/errors.generated.ts';
import { createFakeBridge } from '../../src/bridge/fake';
import { FixActions, FixCard, OPS } from '../../src/features/fix';
import { navRoute } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';

let bridge: ReturnType<typeof createFakeBridge>;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
});

describe('FixCard', () => {
  it('shows a known code’s reason, next step and its fix buttons in table order', () => {
    render(<FixCard code="internal_error" />);
    expect(screen.getByText('后台服务处理这项请求时出错')).toBeTruthy();
    expect(screen.getByText('查看日志')).toBeTruthy();
    const labels = within(document.querySelector<HTMLElement>('[data-stub="FixActions"]')!).getAllByRole('button').map((b) => b.textContent);
    expect(labels).toEqual(['重启后台服务', '复制诊断信息']);
    expect(screen.queryByRole('button', { name: '详情' })).toBeNull();
  });

  it('shows neutral words, 复制诊断信息 and the folded code and detail for a code the table lacks', () => {
    const { container } = render(<FixCard code="bundle_mismatch" detail="Bundle hash does not match" />);
    expect(screen.getByText('这项操作没有完成')).toBeTruthy();
    expect(screen.getByText('查看日志里的详情')).toBeTruthy();
    expect(screen.getByRole('button', { name: '复制诊断信息' })).toBeTruthy();
    expect(container.textContent).not.toContain('bundle_mismatch');
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    expect(container.textContent).toContain('bundle_mismatch');
    expect(container.textContent).toContain('Bundle hash does not match');
  });
});

describe('FixActions', () => {
  it('jumps to the nav target of a nav fix', () => {
    render(<FixActions code="auth_expired" />);
    fireEvent.click(screen.getByRole('button', { name: /打开内核设置/ }));
    // Without the app router, navigate writes the target's route to the hash.
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'kernel', item: 'kcur' })}`);
  });

  it('opens 导入角色包 on the character page’s pack management, not the motion importer', () => {
    render(<FixActions code="pack_rejected" />);
    fireEvent.click(screen.getByRole('button', { name: /导入角色包/ }));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'character', pane: 'manage' })}`);
  });

  it('leaves out the fixes the place already offers', () => {
    render(<FixActions code="load_failed" omit={['reveal_logs']} />);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['导入角色包»']);
  });

  it('calls app.action for copy_diagnostics and reveal_logs and toasts the outcome', async () => {
    const action = vi.spyOn(bridge.app, 'action');
    render(
      <>
        <FixActions code="crash_loop" />
        <ToastHost />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开日志目录' }));
    expect(action).toHaveBeenLastCalledWith('reveal_logs');
    expect(await screen.findByText('已打开日志目录')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '复制诊断信息' }));
    expect(action).toHaveBeenLastCalledWith('copy_diagnostics');
    expect(await screen.findByText('诊断信息已复制')).toBeTruthy();
  });

  it('shows the button busy while the op runs and toasts its failure', async () => {
    let fail!: (e: unknown) => void;
    vi.spyOn(bridge.app, 'action').mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    render(
      <>
        <FixActions code="op_failed" />
        <ToastHost />
      </>,
    );
    const btn = screen.getByRole('button', { name: '复制诊断信息' });
    fireEvent.click(btn);
    expect(btn.hasAttribute('disabled') || btn.getAttribute('aria-busy') === 'true').toBe(true);
    fail(new Error('no clipboard'));
    expect(await screen.findByText('当前环境暂不支持复制诊断信息')).toBeTruthy();
  });

  it('restarts agentd through supervisor.restart', async () => {
    const restart = vi.spyOn(bridge.supervisor, 'restart');
    render(<FixActions code="runner_disconnected" />);
    fireEvent.click(screen.getByRole('button', { name: '重启后台服务' }));
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('retests the voice and the model through agentd’s POST /voice/test and POST /model/test', async () => {
    const request = vi.spyOn(bridge.agentd, 'request');
    render(
      <>
        <FixActions code="speech_failed" />
        <FixActions code="timeout" />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: '重新测试语音服务' }));
    fireEvent.click(screen.getByRole('button', { name: '重新测试模型连接' }));
    await waitFor(() => expect(request.mock.calls.map((c) => `${c[0]} ${c[1]}`)).toEqual(expect.arrayContaining(['POST /voice/test', 'POST /model/test'])));
  });

  it('has a dispatcher for every op target of the table', () => {
    const ops = Object.values((errors as FailureTable).actions).flatMap((a) => (a.kind === 'op' ? [a.target] : []));
    expect(ops.filter((t) => !(t in OPS))).toEqual([]);
  });
});
