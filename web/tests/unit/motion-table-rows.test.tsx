// 动作表: a new selection or one switch draws again only the rows it changes, not the whole table.
import { act, cleanup, fireEvent, render, screen, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MOTIONS } from '../../src/mock/character';
import { MotionTable } from '../../src/pages/character/MotionTable';
import { groupMotions, useMotions } from '../../src/pages/character/useMotions';
import { createFakeBridge } from '../../src/bridge/fake';

const drawn = vi.hoisted(() => ({ n: 0 }));

vi.mock('../../src/ui/game', async (load) => {
  const real = await load<typeof import('../../src/ui/game')>();
  return {
    ...real,
    DarkRow: (p: Parameters<typeof real.DarkRow>[0]) => {
      drawn.n += 1;
      return real.DarkRow(p);
    },
  };
});

afterEach(cleanup);

const GROUPS = groupMotions(MOTIONS);

/** The table as the operator page holds it: its own selection, fresh callbacks and drafts on every render. */
function Table({ dev }: { dev: boolean }) {
  const [sel, setSel] = useState('');
  const m = useMotions({ character: 'si', actions: MOTIONS, toast: () => {} });
  return (
    <MotionTable
      groups={GROUPS}
      value={(a) => m.value(a)}
      changed={{ ...m.changed }}
      sel={sel}
      onSel={(id) => setSel(id)}
      onToggle={(a, on) => m.toggle(a, on)}
      hours={null}
      offline={false}
      lock={false}
      sparse={false}
      saving={false}
      onUndo={() => {}}
      onSave={() => {}}
      externalCommit
      dev={dev}
    />
  );
}

const rowButton = (i: number) => screen.getAllByRole('row')[i]!.querySelector<HTMLButtonElement>('button[aria-pressed]')!;

describe.each([true, false])('动作表 rows (dev %s)', (dev) => {
  it('a selection draws only the rows it lights and unlights', async () => {
    render(<Table dev={dev} />);
    expect(screen.getAllByRole('row').length).toBeGreaterThan(4);
    drawn.n = 0;
    await act(async () => void fireEvent.click(rowButton(1)));
    expect(rowButton(1).getAttribute('aria-pressed')).toBe('true');
    expect(drawn.n).toBe(1);
    drawn.n = 0;
    await act(async () => void fireEvent.click(rowButton(3)));
    expect(rowButton(3).getAttribute('aria-pressed')).toBe('true');
    expect(rowButton(1).getAttribute('aria-pressed')).toBe('false');
    expect(drawn.n).toBe(2);
  });

  it('a switch draws only its own row', async () => {
    render(<Table dev={dev} />);
    const sw = screen.getAllByRole('row')[1]!.querySelector<HTMLButtonElement>('[role=switch]')!;
    const was = sw.getAttribute('aria-checked');
    drawn.n = 0;
    await act(async () => void fireEvent.click(sw));
    expect(sw.getAttribute('aria-checked')).not.toBe(was);
    expect(drawn.n).toBe(1);
  });
});

describe('previewing a motion', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete window.agenticComplex;
  });

  it('shows a hidden character before asking its host to play and does not claim play if showing fails', async () => {
    const bridge = createFakeBridge({surface:'main',still:true}); window.agenticComplex=bridge;
    const original=await bridge.avatar.state(); let visible=false;
    vi.spyOn(bridge.avatar,'state').mockImplementation(async()=>({...original,visible}));
    const show=vi.spyOn(bridge.avatar,'setVisible').mockImplementation(async(v)=>{ visible=v; });
    const play=vi.spyOn(bridge.avatar,'playAction').mockResolvedValue();
    const toast=vi.fn(); const {result}=renderHook(()=>useMotions({character:'si',actions:[],toast}));
    const motion=(await bridge.avatar.actions())[0]!;
    await act(()=>result.current.preview(motion,1));
    expect(show).toHaveBeenCalledWith(true); expect(play).toHaveBeenCalledWith(motion.id,1);
    visible=false; show.mockResolvedValue(); play.mockClear();
    await act(()=>result.current.preview(motion,1));
    expect(play).not.toHaveBeenCalled(); expect(toast.mock.calls.at(-1)?.[0]).toContain('角色仍处于隐藏状态');
  });

  it('ends the finite preview indicator after the motion duration', async () => {
    vi.useFakeTimers();
    const bridge = createFakeBridge({surface:'main',still:true}); window.agenticComplex=bridge;
    const motion = { ...(await bridge.avatar.actions())[0]!, durationS:.1 };
    vi.spyOn(bridge.avatar,'playAction').mockResolvedValue();
    const {result}=renderHook(()=>useMotions({character:'si',actions:[motion],toast:vi.fn()}));
    await act(()=>result.current.preview(motion,1));
    expect(result.current.play?.id).toBe(motion.id);
    await act(async()=>vi.advanceTimersByTime(200));
    expect(result.current.play).toBeNull();
  });
});
