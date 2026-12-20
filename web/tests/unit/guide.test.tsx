import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canOpen } from '../../src/guide/engine';
import { GuideRun, WAIT_MS } from '../../src/guide/GuideRun';
import { TOURS, type GuideTour } from '../../src/guide/tours';
import { FakeAudio } from './fakeAudio';

/** A `[data-guide]` element the page laid out at a box on screen. */
function anchor(id: string, box = { left: 100, top: 120, width: 80, height: 32 }): HTMLElement {
  const el = document.createElement('div');
  el.dataset.guide = id;
  el.getBoundingClientRect = () => ({ ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON: () => box }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

const her = { name: '示例甲' };
const card = () => screen.queryByRole('dialog');

// GuideLayer reads her lines through the fake bridge's voice, which is ready.
beforeEach(() => {
  vi.stubGlobal('AudioContext', FakeAudio);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('weak tour', () => {
  const tour: GuideTour = {
    id: 't', page: 'chat', kind: 'weak',
    steps: [
      { target: 'gone', speaker: 'tip', text: '不在屏上的一步' },
      { target: 'here', speaker: 'tip', text: '在屏上的一步' },
      { speaker: 'her', text: '最后一句' },
    ],
  };

  it('passes over a step whose target is not on screen, then ends done', () => {
    anchor('here');
    const onEnd = vi.fn();
    render(<GuideRun tour={tour} saved={{}} her={her} voice={null} onEnd={onEnd} />);
    expect(card()?.textContent).toContain('在屏上的一步');
    expect(screen.queryByText('不在屏上的一步')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(card()?.textContent).toContain('最后一句');
    expect(card()?.getAttribute('aria-label')).toBe('示例甲');
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(onEnd).toHaveBeenCalledWith('done');
  });
});

describe('strong tour', () => {
  const tour: GuideTour = {
    id: 's', page: 'settings', kind: 'strong', title: '按住说话',
    steps: [
      { speaker: 'her', text: '第一步' },
      { speaker: 'her', text: '第二步' },
    ],
  };

  it('ends at a step whose target is missing instead of passing over it', async () => {
    const onEnd = vi.fn();
    render(<GuideRun tour={{ ...tour, steps: [{ target: 'here', speaker: 'tip', text: '一' }, { target: 'gone', speaker: 'tip', text: '二' }] }} saved={{}} her={her} voice={null} onEnd={onEnd} />);
    expect(card()).toBeNull();
    anchor('here');
    cleanup();
    render(<GuideRun tour={{ ...tour, steps: [{ target: 'here', speaker: 'tip', text: '一' }, { target: 'gone', speaker: 'tip', text: '二' }, { speaker: 'her', text: '三' }] }} saved={{}} her={her} voice={null} onEnd={onEnd} />);
    fireEvent.click(document.querySelector('[data-guide="here"]')!);
    await waitFor(() => expect(onEnd).toHaveBeenCalledWith('missing'), { timeout: WAIT_MS + 1500 });
    expect(screen.queryByText('三')).toBeNull();
  });

  it('teach-import opens at the import button on an empty library, where the operator list and its 管理 are not shown', () => {
    const teach = TOURS.find((t) => t.id === 'teach-import')!;
    expect(canOpen(teach)).toBe(false);
    anchor('char-import');
    expect(canOpen(teach)).toBe(true);
    render(<GuideRun tour={teach} saved={{}} her={her} voice={null} onEnd={() => {}} />);
    expect(card()?.getAttribute('data-guide-card')).toBe('teach-import');
    expect(screen.getByRole('button', { name: '下一步' })).toBeTruthy();
  });

  it('waits for a target that shows only after the click that moved on', async () => {
    const onEnd = vi.fn();
    const here = anchor('here');
    here.addEventListener('click', () => void anchor('later', { left: 400, top: 300, width: 120, height: 32 }));
    render(<GuideRun tour={{ ...tour, steps: [{ target: 'here', speaker: 'tip', text: '一' }, { target: 'later', speaker: 'tip', text: '二' }] }} saved={{}} her={her} voice={null} onEnd={onEnd} />);
    fireEvent.click(here);
    await waitFor(() => expect(card()?.textContent).toContain('二'));
    expect(onEnd).not.toHaveBeenCalled();
  });
});
