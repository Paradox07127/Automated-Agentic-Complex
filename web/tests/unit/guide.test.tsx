import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { placeHer } from '../../src/guide/engine';
import { GuideLayer, REPLAY_GUIDE } from '../../src/guide/GuideLayer';
import { GuideRun } from '../../src/guide/GuideRun';
import type { GuideTour } from '../../src/guide/tours';
import { FakeAudio, played, type AudioNode } from './fakeAudio';
import { WithQuery } from './withQuery';

/** A `[data-guide]` element the page laid out on screen. */
function anchor(id: string) {
  const el = document.createElement('div');
  el.dataset.guide = id;
  el.getBoundingClientRect = () => new DOMRect(100, 120, 80, 32);
  document.body.appendChild(el);
}

function run(steps: GuideTour['steps']) {
  const onEnd = vi.fn();
  render(<GuideRun tour={{ id: 't', page: 'chat', steps }} saved={{}} her={{ name: '示例甲' }} voice={null} onEnd={onEnd} />);
  return onEnd;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

it('her box covers no key it speaks of while there is room beside them', () => {
  const keys = { left: 128, top: 149, width: 196, height: 326 };
  expect(placeHer(keys, { width: 460, height: 156 }, { width: 1109, height: 617 }).left).toBeGreaterThan(keys.left + keys.width);
});

it('a page tour passes over a step whose target is not on screen and can be finished', () => {
  anchor('here');
  const onEnd = run([{ target: 'gone', speaker: 'tip', text: '一' }, { target: 'here', speaker: 'tip', text: '二' }, { speaker: 'her', text: '三' }]);
  fireEvent.keyDown(document.body, { key: 'Escape', isComposing: true });
  expect(onEnd).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog').textContent).toContain('二');
  fireEvent.click(screen.getByRole('button', { name: '下一步' }));
  expect(screen.getByRole('dialog').textContent).toContain('三');
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  expect(onEnd).toHaveBeenCalled();
});

it('a click on the framed target goes on to the step it opened; a step whose page never draws its target is passed over', async () => {
  anchor('here');
  document.querySelector('[data-guide="here"]')!.addEventListener('click', () => anchor('opened'));
  run([{ target: 'here', speaker: 'tip', text: '一' }, { target: 'opened', speaker: 'tip', text: '二' }, { target: 'gone', speaker: 'tip', at: { page: 'chat' }, text: '三' }, { speaker: 'her', text: '四' }]);
  fireEvent.click(document.querySelector('[data-guide="here"]')!);
  await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('二'));
  fireEvent.click(screen.getByRole('button', { name: '下一步' }));
  await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('四'));
});

it('a step at a switch waits until it is saved on', async () => {
  anchor('switch');
  const key = document.querySelector<HTMLElement>('[data-guide="switch"]')!;
  key.dataset.on = 'false';
  run([{ target: 'switch', speaker: 'tip', text: '一' }, { speaker: 'her', text: '二' }]);
  fireEvent.click(key);
  fireEvent.click(screen.getByRole('button', { name: '下一步' }));
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.getByRole('dialog').textContent).toContain('一');
  key.dataset.on = 'true';
  await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('二'));
});

it('opens no tour until the saved volume is read, so her line plays at it', async () => {
  played.length = 0;
  vi.stubGlobal('AudioContext', FakeAudio);
  const bridge = (window.agenticComplex = createFakeBridge({ surface: 'main', still: true }));
  let read!: () => void;
  const settings = await bridge.settings.read();
  vi.spyOn(bridge.settings, 'read').mockReturnValue(new Promise((r) => (read = () => r({ ...settings, saved: { ...settings.saved, voice_volume: 0 } }))));
  for (const id of ['home-pages', 'home-tools', 'home-notice']) anchor(id);
  render(<GuideLayer page="home" still={false} />, { wrapper: WithQuery });
  window.dispatchEvent(new Event(REPLAY_GUIDE));
  await new Promise((r) => setTimeout(r, 100));
  expect(screen.queryByRole('dialog')).toBeNull();
  read();
  await screen.findByRole('dialog');
  await waitFor(() => expect(played).toHaveLength(1));
  expect((played[0]!.source.to[0] as AudioNode).gain!.value).toBe(0);
});

it('keeps the step count accurate when a clicked target unmounts itself or an unshown step is skipped', async () => {
  anchor('vanish');
  const vanish = document.querySelector<HTMLElement>('[data-guide="vanish"]')!;
  vanish.addEventListener('click', () => {
    vanish.remove();
    anchor('next');
  });
  run([
    { target: 'vanish', speaker: 'tip', text: '一' },
    { target: 'next', speaker: 'tip', text: '二' },
    { target: 'gone', speaker: 'tip', at: { page: 'chat' }, text: '三' },
    { speaker: 'her', text: '四' },
  ]);
  expect(screen.getByRole('dialog').textContent).toContain('1/3');
  fireEvent.click(vanish);
  await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('二'));
  await new Promise((r) => setTimeout(r, 30));
  expect(screen.getByRole('dialog').textContent).toContain('2/4');
  fireEvent.click(screen.getByRole('button', { name: '下一步' }));
  await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('四'), { timeout: 3000 });
  expect(screen.getByRole('dialog').textContent).toContain('3/3');
});
