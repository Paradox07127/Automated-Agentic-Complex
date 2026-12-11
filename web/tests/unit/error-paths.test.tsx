// Each failure path reads the shared code table (protocol/errors/errors.json): the package check, the diag process rows
// and the first-run toasts say its reason, keep the code and detail, and blame no part a code did not name.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import errors from '../../../protocol/errors/errors.json';
import type { PackageCandidate } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ProcessState } from '../../src/bridge/protocol';
import { codeText } from '../../src/domain/errorText';
import { processesOf } from '../../src/pages/diag/status';
import { ProcRow } from '../../src/pages/diag/ProcRow';
import { usePackageImport } from '../../src/pages/character/PackageImport';
import { useOnboarding } from '../../src/pages/onboarding/useOnboarding';
import { toast as pushToast } from '../../src/shell/toast';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

const ROW = Object.fromEntries(errors.errors.map((e) => [e.code, e]));
const row = (code: string) => ROW[code]!;
const noop = () => {};

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  vi.mocked(pushToast).mockClear();
});

describe('errorText: codes the shared table covers', () => {
  it('reads them from the table', () => {
    expect(codeText('unknown_character')).toBe(`${row('unknown_character').user_reason}，${row('unknown_character').user_next}`);
    expect(codeText('switching')).toContain(row('switching').user_reason);
  });
});

describe('package import', () => {
  function Flow() {
    const flow = usePackageImport(noop, noop);
    return (
      <>
        <button type="button" onClick={() => flow.start()}>
          开始
        </button>
        {flow.node}
      </>
    );
  }

  it('shows a check failure inline: the table reason and next step, the code and the tool detail under 详情', async () => {
    const candidates: PackageCandidate[] = [{ index: 0, source: '/p/x', file: 'x', error: 'file_length_mismatch: runtime/frame.bin length differs' }];
    vi.spyOn(window.agenticComplex!.character, 'importPackage').mockResolvedValue({ ok: true, token: 't1', candidates } as never);
    render(<Flow />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const item = within(await screen.findByRole('dialog')).getByRole('listitem');
    expect(item.textContent).toContain(row('file_length_mismatch').user_reason);
    expect(item.textContent).toContain(row('file_length_mismatch').user_next);
    expect(item.textContent).toContain('代码 file_length_mismatch');
    fireEvent.click(within(item).getByRole('button', { name: /详情/ }));
    expect(item.querySelector('[data-part="raw"]')?.textContent).toBe('runtime/frame.bin length differs');
  });
});

describe('diag process rows', () => {
  const sup = (avatar: ProcessState & { code?: string; detail?: string }) => ({ agentd: { state: 'running' as const, pid: 1 }, avatar });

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

describe('onboarding toasts', () => {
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
    expect(said[1]).toContain(`导入未完成：${row('missing_character_definition').user_reason}`);
  });
});
