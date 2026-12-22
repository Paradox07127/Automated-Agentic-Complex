// Diag parts that a page redraw reaches: work that the unchanged data does not need is not done again.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import i18next from '../../src/i18n';
import { ErrorPanel } from '../../src/pages/diag/ErrorPanel';
import { ProcRow, type ProcRowProps } from '../../src/pages/diag/ProcRow';
import { processesOf } from '../../src/pages/diag/status';
import { useProcSamples, type ProcSample } from '../../src/pages/diag/useProcSamples';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

it('错误 does not group and date the records again when the page around it is drawn for something else', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  const go = () => {};
  let redraw = () => {};
  function Page() {
    const [n, setN] = useState(0);
    redraw = () => setN(n + 1);
    return <ErrorPanel now={1_000} go={go} />;
  }
  render(
    <QueryClientProvider client={createQueryClient()}>
      <Page />
    </QueryClientProvider>,
  );
  await screen.findAllByRole('button', { expanded: false });
  const dated = vi.spyOn(Date.prototype, 'toDateString');
  act(() => redraw());
  expect(dated).not.toHaveBeenCalled();
});

const at = (s: number) => 1_000_000 + s * 2000;
const SAMPLES: ProcSample[] = Array.from({ length: 30 }, (_, i) => ({ at: at(i), cpu: { agentd: 2 + (i % 5) }, mem: { agentd: 150 } }));

it('a process row drawn again with the same readings does not work its chart out again', () => {
  const [p] = processesOf({ agentd: { state: 'running', pid: 1, cpuPercent: 3, memoryMB: 150 } }, 'connected');
  const props: ProcRowProps = { p: p!, metric: 'cpu', samples: SAMPLES, now: at(29), uptime: null, stale: false, action: undefined, highlight: false, onLogs: () => {}, onRestart: () => {} };
  const { rerender } = render(<ProcRow {...props} />);
  const t = vi.spyOn(i18next, 't');
  rerender(<ProcRow {...props} highlight />);
  expect(t.mock.calls.filter(([k]) => String(k).includes('line.aria'))).toEqual([]);
});

it('a supervisor read that changes nothing in the latest reading keeps the samples as they were', () => {
  const read = (cpu: number) => ({ data: { agentd: { state: 'running' as const, pid: 1, cpuPercent: cpu, memoryMB: 150 } }, dataUpdatedAt: 5, refetch: () => {} });
  const { result, rerender } = renderHook(({ r }) => useProcSamples(r, 0, false, [], 7), { initialProps: { r: read(3) } });
  const first = result.current;
  rerender({ r: read(3) });
  expect(result.current).toBe(first);
  rerender({ r: read(4) });
  expect(result.current.at(-1)?.cpu.agentd).toBe(4);
  expect(result.current).toHaveLength(1);
});
