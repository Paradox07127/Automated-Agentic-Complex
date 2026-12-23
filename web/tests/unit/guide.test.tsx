import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GuideRun } from '../../src/guide/GuideRun';
import type { GuideTour } from '../../src/guide/tours';

/** A `[data-guide]` element the page laid out on screen. */
function anchor(id: string) {
  const el = document.createElement('div');
  el.dataset.guide = id;
  el.getBoundingClientRect = () => new DOMRect(100, 120, 80, 32);
  document.body.appendChild(el);
}

function run(kind: GuideTour['kind'], steps: GuideTour['steps']) {
  const onEnd = vi.fn();
  render(<GuideRun tour={{ id: 't', page: 'chat', kind, steps }} saved={{}} her={{ name: '示例甲' }} voice={null} onEnd={onEnd} />);
  return onEnd;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

it('a page tour passes over a step whose target is not on screen and can be finished', () => {
  anchor('here');
  const onEnd = run('weak', [{ target: 'gone', speaker: 'tip', text: '一' }, { target: 'here', speaker: 'tip', text: '二' }, { speaker: 'her', text: '三' }]);
  expect(screen.getByRole('dialog').textContent).toContain('二');
  fireEvent.click(screen.getByRole('button', { name: '下一步' }));
  expect(screen.getByRole('dialog').textContent).toContain('三');
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  expect(onEnd).toHaveBeenCalledWith('done');
});

it('a tour that blocks the page ends when its target never shows, so the page is not left blocked', async () => {
  anchor('here');
  const onEnd = run('strong', [{ target: 'here', speaker: 'tip', text: '一' }, { target: 'gone', speaker: 'tip', text: '二' }]);
  fireEvent.click(document.querySelector('[data-guide="here"]')!);
  await waitFor(() => expect(onEnd).toHaveBeenCalledWith('missing'), { timeout: 3000 });
});
