// Page leftovers: task mocks in agentd's shapes, the run plan item, activity labels in Chinese, the overview
// kernel-off demo and the motions save reason.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createDispatcher } from '../../src/bridge/fake/agentd';
import { exampleRoutes } from '../../src/bridge/fake/endpoints';
import { ACTIVITY_LABEL, activityLabel } from '../../src/domain';
import { mockRoutes, type MockRoute } from '../../src/mock';
import { MOTIONS } from '../../src/mock/character';
import { MotionTable } from '../../src/pages/character/MotionTable';
import { groupMotions, useMotions } from '../../src/pages/character/useMotions';
import { loadOverview } from './overviewReads';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const dispatch = (extra: MockRoute[] = []) => createDispatcher([...exampleRoutes, ...mockRoutes, ...extra]);
const serve = (extra: MockRoute[] = []) => {
  const d = dispatch(extra);
  return vi.spyOn(getBridge().agentd, 'request').mockImplementation((method, path, body) => d(method, path, body));
};

describe('activity labels live in domain', () => {
  it('names every activity.py activity in Chinese and an unknown id 其他活动', () => {
    expect(ACTIVITY_LABEL.editing_code).toBe('写代码');
    expect(activityLabel('editing_code')).toBe('写代码');
    expect(activityLabel('juggling')).toBe('其他活动');
  });

  it('the overview reads the current activity from /diag/state context and shows it in Chinese', async () => {
    const diag = (activity: string | null) => [{ method: 'GET' as const, path: '/diag/state', handler: () => ({ status: 200, body: { context: { activity: activity && { activity, confidence: 0.9, corrected: false, until: null, mode: 'rule', state: 'stable' } } } }) }];
    serve(diag('watching_video'));
    expect((await loadOverview(null, false)).activity).toBe('看视频');
    vi.restoreAllMocks();
    serve(diag('juggling'));
    const s = await loadOverview(null, false);
    expect(s.activity).toBe('其他活动');
  });
});

/** The character motion table with its save logic. */
function Motions({ toast }: { toast: (m: string) => void }) {
  const m = useMotions({ character: 'si', actions: MOTIONS, toast });
  return (
    <MotionTable
      groups={groupMotions(MOTIONS)}
      value={m.value}
      changed={m.changed}
      sel=""
      onSel={() => {}}
      onToggle={m.toggle}
      hours={null}
      offline={false}
      lock={false}
      sparse={false}
      saving={m.saving}
      onUndo={m.undo}
      onSave={m.save}
      dev
    />
  );
}

describe('small fixes', () => {
  it('motions: an adjusted reason the page does not know names the renderer and keeps the code', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const toast = vi.fn();
    vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: { nod: true }, adjusted: [{ id: 'nod', reason: 'host_policy_x' }] });
    render(<Motions toast={toast} />);
    const nod = screen.getByRole('switch', { name: '点头附和' });
    expect(nod.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(nod);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(String(toast.mock.calls[0]?.[0])).toContain('角色渲染程序没有完成这项操作（代码 host_policy_x）');
  });

  it('motions: a name cut by the column keeps its full text as the tooltip', () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    render(<Motions toast={vi.fn()} />);
    expect(screen.getByText('点头附和').getAttribute('title')).toBe('点头附和');
  });
});
