// 动作表: a new selection or one switch draws again only the rows it changes, not the whole table.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MOTIONS } from '../../src/mock/character';
import { MotionTable } from '../../src/pages/character/MotionTable';
import { groupMotions, useMotions } from '../../src/pages/character/useMotions';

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
