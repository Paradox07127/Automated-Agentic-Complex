// Mounting 动作 → 编排 over the fake bridge and finding its parts, for the motion-* tests.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import type { Toast } from '../../src/shell/feedback';
import { MotionSettings } from '../../src/pages/character/motions/MotionSettings';

export const IDLE = 'idle_a';
export const RELAX = 'relax_a';
export const TO_RELAX = 'relax_in_a';
export const THINK = 'think_a';
export const PONDER = 'ponder_start';
export const PONDER_LOOP = 'ponder_loop';
export const PONDER_END = 'ponder_end';
export const PAT = 'pat_a';
export const WAVE = 'wave_a';
export const FIDGET = 'fidget_a';

export const click = (el: Element) => act(async () => void fireEvent.click(el));
export const save = () => click(screen.getByRole('button', { name: '保存' }));

/** The idle.t1 use on FIDGET, which the tests give draw times. */
export const tierUse = () => MOTION_GRAPH.clips.find((c) => c.name === FIDGET)!.uses[0] as Record<string, unknown>;

export async function mount(toast: Toast = vi.fn<Toast>(), offline = false) {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MotionSettings character="si" switching={false} offline={offline} toast={toast} />
    </QueryClientProvider>,
  );
  await screen.findByRole('radiogroup', { name: '池子类型' });
}

export function row(key: string) {
  const el = document.querySelector<HTMLElement>(`[data-chain="${key}"]`);
  if (!el) throw new Error(`no row ${key}`);
  return el;
}

export const rows = () => [...document.querySelectorAll<HTMLElement>('[data-chain]')].map((r) => r.dataset.chain);
export const pool = () => document.querySelector<HTMLElement>('[data-pool]')!;
export const detail = () => document.querySelector<HTMLElement>('[data-chain-detail]')!;
export const weight = (key: string) => within(row(key)).getByRole('spinbutton') as HTMLInputElement;
/** The row's ▶ (the dark row's press). */
export const playRow = (key: string) => row(key).querySelector<HTMLButtonElement>('button[aria-pressed]')!;

/** Shows 事件反应 and picks the event pool `key`. */
export async function toEvent(key: string) {
  // A two-option GameSeg flips on a click of its selected option.
  const events = screen.getByRole('radio', { name: /^事件反应/ });
  if (events.getAttribute('aria-checked') !== 'true') await click(events);
  await click(document.querySelector(`[data-pool-cell="${key}"]`)!);
}

/** Opens the chain `key` of session.thinking under 事件反应. */
export async function openChain(key: string) {
  await toEvent('session.thinking');
  await click(within(row(key)).getByRole('button', { name: /^展开/ }));
  return detail();
}

export async function setWeight(key: string, w: string) {
  const input = weight(key);
  await act(async () => {
    fireEvent.change(input, { target: { value: w } });
    fireEvent.blur(input);
  });
}
