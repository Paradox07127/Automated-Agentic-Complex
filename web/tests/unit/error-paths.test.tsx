// Each failure path reads the shared code table (protocol/errors/errors.json): the switch, the live preview, the package import,
// the diag process rows and the first-run toasts say its reason, keep the code and detail, and blame no part a code did not name.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import errors from '../../../protocol/errors/errors.json';
import type { PackageCandidate, PackageImportRequest, PreviewPlacement } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, ProcessState } from '../../src/bridge/protocol';
import { codeText } from '../../src/domain/errorText';
import { useLivePreview } from '../../src/features/character/usePreview';
import { processesOf } from '../../src/pages/diag/status';
import { ProcRow } from '../../src/pages/diag/ProcRow';
import { PackageDialog, usePackageImport } from '../../src/pages/character/PackageImport';
import { Stage, type StageProps } from '../../src/pages/character/Stage';
import { useSwitch } from '../../src/pages/character/useSwitch';
import { useOnboarding } from '../../src/pages/onboarding/useOnboarding';
import { toast as pushToast } from '../../src/shell/toast';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

const ROW = Object.fromEntries(errors.errors.map((e) => [e.code, e]));
const row = (code: string) => ROW[code]!;
const noop = () => {};

let bridge: AgenticComplexBridge;
beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  vi.mocked(pushToast).mockClear();
});

describe('P9 errorText: codes the shared table covers', () => {
  it('reads them from the table', () => {
    expect(codeText('unknown_character')).toBe(`${row('unknown_character').user_reason}，${row('unknown_character').user_next}`);
    expect(codeText('switching')).toContain(row('switching').user_reason);
  });
});

const CEDAR = { id: 'cedar', name: '示例丙', en: 'CEDAR', active: false };
const stageProps: StageProps = { name: '示例乙', activity: null, offline: false, backoff: null, onRestart: noop, sw: { phase: 'idle' }, currentName: '示例乙', onRetry: noop, onDismiss: noop };

describe('P1/P2/P9 character switch', () => {
  function Harness() {
    const sw = useSwitch({ initial: { phase: 'idle' }, runningTasks: async () => [], ask: (spec) => spec.onConfirm(), onDone: noop });
    return (
      <>
        <button type="button" onClick={() => sw.request(CEDAR, 'si', '示例乙')}>
          go
        </button>
        <Stage {...stageProps} sw={sw.state} onRetry={sw.retry} onDismiss={sw.dismiss} />
        <output data-testid="failure">{sw.state.phase === 'failed' ? JSON.stringify(sw.state.failure) : ''}</output>
      </>
    );
  }
  const go = async () => {
    render(<Harness />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })));
    return screen.findByRole('alert');
  };

  it('says the renderer code from the table and keeps the detail the shell passes', async () => {
    vi.spyOn(bridge.character, 'switchTo').mockResolvedValue({ ok: false, stage: 'avatar', reason: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in D:\\c\\cedar' } as never);
    const alert = await go();
    expect(alert.textContent).toContain(row('pack_frame_missing').user_reason);
    expect(JSON.parse(screen.getByTestId('failure').textContent!)).toEqual({ code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in D:\\c\\cedar' });
  });

  it('says switch_timeout from the table', async () => {
    vi.spyOn(bridge.character, 'switchTo').mockResolvedValue({ ok: false, stage: 'avatar', reason: 'switch_timeout' });
    expect((await go()).textContent).toContain(row('switch_timeout').user_reason);
  });

  it('puts an unknown code at prepare down to the backend, not the renderer, with its code', async () => {
    vi.spyOn(bridge.character, 'switchTo').mockResolvedValue({ ok: false, stage: 'prepare', reason: 'quota_exceeded' });
    const alert = await go();
    expect(alert.textContent).toContain('后台服务没有完成这项操作');
    expect(alert.textContent).toContain('代码 quota_exceeded');
    expect(alert.textContent).not.toContain('角色渲染进程未返回原因');
  });
});

describe('P7 live preview', () => {
  const RECT = { x: 40, y: 120, width: 600, height: 360, top: 120, left: 40, right: 640, bottom: 480, toJSON: () => ({}) } as DOMRect;
  function Probe() {
    const [el, setEl] = useState<HTMLDivElement | null>(null);
    const p = useLivePreview(el, { character: 'si', action: undefined, blocked: false });
    return (
      <div ref={setEl} data-preview-stage="">
        <output data-testid="preview">{p.phase === 'failed' ? `${p.message}|${JSON.stringify(p.failure)}` : p.phase}</output>
      </div>
    );
  }

  it('keeps the shell code and detail and says the table reason', async () => {
    const show = vi.fn((_: PreviewPlacement) => Promise.reject({ code: 'preview_first_frame_timeout', detail: 'no frame in 8000 ms' }));
    window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, preview: { ...bridge.avatar.preview, show, hide: async () => {} } } };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-preview-stage') ? RECT : ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect);
    });
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('preview').textContent).toContain('|'));
    const [message, failure] = screen.getByTestId('preview').textContent!.split('|');
    expect(message).toContain(row('preview_first_frame_timeout').user_reason);
    expect(JSON.parse(failure!)).toEqual({ code: 'preview_first_frame_timeout', detail: 'no frame in 8000 ms' });
  });
});

describe('P10 package import', () => {
  it('shows a check failure inline: the table reason and next step, the code and the tool detail under 详情', () => {
    const candidates: PackageCandidate[] = [{ index: 0, source: '/p/x', file: 'x', error: 'file_length_mismatch: runtime/frame.bin length differs' }];
    render(<PackageDialog candidates={candidates} onInstall={noop} onCancel={noop} />);
    const item = document.querySelector('[data-package="0"]') as HTMLElement;
    expect(item.textContent).toContain(row('file_length_mismatch').user_reason);
    expect(item.textContent).toContain(row('file_length_mismatch').user_next);
    expect(item.textContent).toContain('代码 file_length_mismatch');
    fireEvent.click(within(item).getByRole('button', { name: /详情/ }));
    expect(item.querySelector('[data-part="raw"]')?.textContent).toBe('runtime/frame.bin length differs');
  });

  it('says each install failure from the table, and an unknown code as the import not finishing with its code', async () => {
    const results = [
      { index: 0, source: '/p/a', name: '甲', id: 'a', outcome: 'failed', reason: 'invalid_persona_or_lore: persona.md: bad front matter' },
      { index: 1, source: '/p/b', name: '乙', id: 'b', outcome: 'failed', reason: 'quota_exceeded: disk full' },
    ];
    const candidates = [
      { index: 0, source: '/p/a', file: 'a', id: 'a', name: '甲', incomingVersion: '1', installedVersion: null, relation: 'new' },
      { index: 1, source: '/p/b', file: 'b', id: 'b', name: '乙', incomingVersion: '1', installedVersion: null, relation: 'new' },
    ];
    vi.spyOn(bridge.character, 'importPackage').mockImplementation((async (r: PackageImportRequest) =>
      r.step === 'check' ? { ok: true, token: 't', candidates } : { ok: true, results }) as never);
    const toast = vi.fn();
    function Harness() {
      const flow = usePackageImport(toast, noop);
      return (
        <>
          <button type="button" onClick={() => flow.start()}>
            开始
          </button>
          {flow.node}
        </>
      );
    }
    render(<Harness />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    await act(async () => void fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^导入 \d+ 个$/ })));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    const said = String(toast.mock.calls[0]?.[0]);
    expect(said).toContain(`甲：${row('invalid_persona_or_lore').user_reason}`);
    expect(said).toContain('乙：导入流程没有完成这项操作（代码 quota_exceeded）');
  });
});

describe('P4/P12 diag process rows', () => {
  const sup = (avatar: ProcessState & { code?: string; detail?: string }) => ({ agentd: { state: 'running', pid: 1 }, avatar });

  it('says why the renderer restarts, from the code the shell reports beside the state', () => {
    const [, avatar] = processesOf(sup({ state: 'backoff(4)', pid: null, backoff: 4, code: 'pack_frame_missing', detail: 'error: pack_frame_missing: no frame.bin' }), 'connected');
    expect(avatar?.status_text).toBe(`重启中：${row('pack_frame_missing').user_reason}`);
    expect(avatar?.cause).toEqual({ code: 'pack_frame_missing', detail: 'error: pack_frame_missing: no frame.bin' });
    render(<ProcRow p={avatar!} metric="cpu" samples={[]} now={0} uptime={null} stale={false} action={undefined} highlight={false} onLogs={noop} onRestart={noop} />);
    const plate = document.querySelector('[data-nav-target="proc-avatar"]') as HTMLElement;
    expect(plate.textContent).toContain(row('pack_frame_missing').user_reason);
    expect(plate.textContent).toContain('代码 pack_frame_missing');
  });

  it('reads a code as the failed(…) reason', () => {
    const [, avatar] = processesOf(sup({ state: 'failed(crash_loop)', pid: null }), 'connected');
    expect(avatar?.cause).toEqual({ code: 'crash_loop' });
    expect(avatar?.status_text).toBe(`启动失败：${row('crash_loop').user_reason}`);
    expect(avatar?.state_text).toBe('启动失败');
  });
});

describe('P9 onboarding toasts', () => {
  function Probe() {
    const o = useOnboarding();
    return (
      <>
        <button type="button" onClick={() => o.pick('cedar')}>
          pick
        </button>
        <button type="button" onClick={o.importPackage}>
          import
        </button>
      </>
    );
  }
  const mount = () => {
    const root = createRootRoute({ component: Probe });
    render(<RouterProvider router={createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) })} />);
  };

  it('says a failed switch and import from the table', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'onboarding', still: true });
    const b = window.agenticComplex;
    vi.spyOn(b.character, 'switchTo').mockResolvedValue({ ok: false, stage: 'prepare', reason: 'pack_rejected' });
    vi.spyOn(b.character, 'importPackage').mockResolvedValue({ ok: false, reason: 'missing_character_definition: character.json' });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'pick' }));
    await waitFor(() => expect(pushToast).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'import' }));
    await waitFor(() => expect(pushToast).toHaveBeenCalledTimes(2));
    const said = vi.mocked(pushToast).mock.calls.map((c) => c[0]);
    expect(said[0]).toContain(`切换角色失败：${row('pack_rejected').user_reason}`);
    expect(said[1]).toContain(`导入失败：${row('missing_character_definition').user_reason}`);
  });
});
