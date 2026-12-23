// Mounting 动作编排 over the fake bridge and finding its parts, for the motion-* tests.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createQueryClient } from '../../src/data/queryClient';
import { MotionGraph } from '../../src/pages/character/graph/MotionGraph';
import type { ConfirmSpec, Toast } from '../../src/shell/feedback';

export const IDLE = 'idle_a';
export const THINK = 'think_a';
export const PONDER = 'ponder_start';
export const PONDER_LOOP = 'ponder_loop';
export const PONDER_END = 'ponder_end';
export const PAT = 'pat_a';
export const WAVE = 'wave_a';
export const FIDGET = 'fidget_a';

/** 17 key bones stacked 10 cm apart and moved `dx` cm sideways: two such poses are |dx₁ − dx₂| cm apart. */
export const pose = (dx: number) => Array.from({ length: 17 }, (_, i) => [dx, i * 10, 0]);
/** A clip that starts and ends in `pose(dx)`. */
export const still = (dx: number) => ({ start: pose(dx), end: pose(dx) });

export const click = (el: Element) => act(async () => void fireEvent.click(el));
export const save = () => click(screen.getByRole('button', { name: '保存' }));

export async function mount(toast: Toast = () => {}, o: { ask?: (s: ConfirmSpec) => void; offline?: boolean; switching?: boolean } = {}) {
  const view = render(
    <QueryClientProvider client={createQueryClient()}>
      <MotionGraph character="si" name="祀" switching={!!o.switching} offline={!!o.offline} toast={toast} ask={o.ask ?? ((s) => s.onConfirm())} />
    </QueryClientProvider>,
  );
  await screen.findByRole('group', { name: '动作图' });
  return view;
}

export const canvas = () => screen.getByRole('group', { name: '动作图' });
export const nodes = () => [...canvas().querySelectorAll<HTMLElement>('[data-node]')];
/** The node whose name starts with `name` (a segment's is `name，role，length`). */
export const node = (name: string) => {
  const n = nodes().find((x) => (x.getAttribute('aria-label') ?? '').split('，')[0] === name);
  if (!n) throw new Error(`no node ${name}`);
  return n;
};
export const trigger = (name: string) => nodes().find((x) => x.getAttribute('aria-label') === `触发：${name}`)!;
export const inspector = () => screen.getByRole('complementary', { name: '检视' });
export const unsaved = () => document.querySelector('[data-unsaved]')?.textContent ?? '';

export async function toView(title: string) {
  await click(screen.getByRole('button', { name: /^动作图分组/ }));
  await click(screen.getByRole('option', { name: title }));
}

/** Selects a node and returns the inspector. */
export async function pick(el: Element) {
  await click(el);
  return inspector();
}

/** Opens a fold of the inspector by its title. */
export async function openFold(title: string) {
  const head = within(inspector()).getByRole('button', { name: new RegExp(`^${title}`) });
  if (head.getAttribute('aria-expanded') !== 'true') await click(head);
}
