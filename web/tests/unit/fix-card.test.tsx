// The fix card: a code's reason, next step and fix buttons from protocol/errors/errors.json; nav buttons jump, op buttons
// call the bridge method the page that owns them calls and toast the outcome.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import errors from '../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureTable } from '../../../protocol/errors/errors.generated.ts';
import { createFakeBridge } from '../../src/bridge/fake';
import { FixActions, OPS } from '../../src/features/fix';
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

describe('FixActions', () => {
  it('opens 导入角色包 on the character page’s pack management, not the motion importer', () => {
    render(<FixActions code="pack_rejected" />);
    fireEvent.click(screen.getByRole('button', { name: /导入角色包/ }));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'character', pane: 'manage' })}`);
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
