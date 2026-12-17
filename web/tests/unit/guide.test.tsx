// Page tours: a weak tour passes over a step whose target is not on screen and does not open with none on screen; a strong step
// without a target takes a click anywhere only after 600 ms; Esc skips and marks the tour seen; `{key:…}` shows the saved key.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { anchorOf, canOpen, fillKeys } from '../../src/guide/engine';
import { GuideLayer, REPLAY_GUIDE, startTour } from '../../src/guide/GuideLayer';
import { ARM_MS, GuideRun, WAIT_MS } from '../../src/guide/GuideRun';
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

  it('counts only the steps this run shows', () => {
    anchor('here');
    render(<GuideRun tour={{ ...tour, steps: [tour.steps[1]!, { target: 'off', speaker: 'tip', text: '关着的一步' }, tour.steps[2]!, tour.steps[0]!] }} saved={{}} her={her} voice={null} onEnd={() => {}} />);
    expect(card()?.textContent).toContain('1/2');
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(card()?.textContent).toContain('最后一句');
    expect(card()?.textContent).toContain('2/2');
    expect(screen.getByRole('button', { name: '完成' })).toBeTruthy();
  });

  it('a click on the target moves on and the target still gets it', () => {
    const el = anchor('here');
    const own = vi.fn();
    el.addEventListener('click', own);
    render(<GuideRun tour={tour} saved={{}} her={her} voice={null} onEnd={() => {}} />);
    fireEvent.click(el);
    expect(own).toHaveBeenCalledOnce();
    expect(card()?.textContent).toContain('最后一句');
  });

  it('does not open while none of its targets is on screen, nor before its first one is', async () => {
    expect(canOpen(tour)).toBe(false);
    anchor('here');
    expect(canOpen(tour)).toBe(false);
    anchor('gone');
    expect(canOpen(tour)).toBe(true);
  });

  it('the page tour opened again with 「?」 does not show with every target gone', async () => {
    const read = vi.spyOn(getBridge().settings, 'read');
    render(
      <QueryClientProvider client={new QueryClient()}>
        <GuideLayer page="memory" still={false} demo={null} />
      </QueryClientProvider>,
    );
    act(() => void window.dispatchEvent(new Event(REPLAY_GUIDE)));
    await waitFor(() => expect(read).toHaveBeenCalled());
    await act(async () => {});
    expect(card()).toBeNull();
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

  it('a step without a target takes a click anywhere only after 600 ms', () => {
    vi.useFakeTimers();
    const onEnd = vi.fn();
    const { container } = render(<GuideRun tour={tour} saved={{}} her={her} voice={null} onEnd={onEnd} />);
    const block = () => container.querySelector<HTMLElement>('[data-guide-block]')!;
    act(() => void vi.advanceTimersByTime(ARM_MS - 1));
    fireEvent.click(block());
    expect(card()?.textContent).toContain('第一步');
    act(() => void vi.advanceTimersByTime(1));
    fireEvent.click(block());
    expect(card()?.textContent).toContain('第二步');
    // The next step waits again.
    fireEvent.click(block());
    expect(onEnd).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(ARM_MS));
    fireEvent.click(block());
    expect(onEnd).toHaveBeenCalledWith('done');
  });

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

  it('a step with `next` shows 下一步, which moves on, and its target still moves on when clicked', () => {
    const onEnd = vi.fn();
    const row = anchor('switch');
    const own = vi.fn();
    row.addEventListener('click', own);
    render(
      <GuideRun
        tour={{ ...tour, steps: [{ target: 'switch', speaker: 'tip', text: '一', next: true }, { target: 'switch', speaker: 'tip', text: '二', next: true }, { speaker: 'her', text: '三' }] }}
        saved={{}}
        her={her}
        voice={null}
        onEnd={onEnd}
      />,
    );
    expect(card()?.textContent).toContain('一');
    expect(card()?.textContent).not.toContain('点亮起的位置继续');
    expect(document.activeElement?.textContent).toContain('下一步');
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(card()?.textContent).toContain('二');
    fireEvent.click(row);
    expect(own).toHaveBeenCalledOnce();
    expect(card()?.textContent).toContain('三');
    // The last step has no target and no `next`: no button, a click anywhere once armed.
    expect(screen.queryByRole('button', { name: '完成' })).toBeNull();
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('a step without `next` shows no 下一步', () => {
    anchor('here');
    render(<GuideRun tour={{ ...tour, steps: [{ target: 'here', speaker: 'tip', text: '一' }, { speaker: 'her', text: '二' }] }} saved={{}} her={her} voice={null} onEnd={() => {}} />);
    expect(card()?.textContent).toContain('点亮起的位置继续');
    expect(screen.queryByRole('button', { name: '下一步' })).toBeNull();
  });
});

describe('anchorOf', () => {
  it('finds a settings row by `set-<row id>` through its data-nav-target', () => {
    const row = anchor('unused');
    delete row.dataset.guide;
    row.dataset.navTarget = 'set-plugins.voice';
    expect(anchorOf('set-plugins.voice')).toBe(row);
    expect(anchorOf('plugins.voice')).toBeNull();
  });

  it('prefers a `data-guide` of the same name', () => {
    const row = anchor('x');
    row.dataset.navTarget = 'set-perm';
    const tab = anchor('set-perm');
    expect(anchorOf('set-perm')).toBe(tab);
  });
});

describe('startTour', () => {
  it('goes to the tour’s start, runs it there and does not mark it seen', async () => {
    window.location.hash = '#/chat';
    const mark = vi.spyOn(getBridge().guide, 'mark');
    vi.spyOn(getBridge().guide, 'state').mockResolvedValue({ seen: ['home', 'chat', 'settings'] });
    const view = (page: string) => (
      <QueryClientProvider client={new QueryClient()}>
        <GuideLayer page={page} still={false} demo={null} />
      </QueryClientProvider>
    );
    const { rerender } = render(view('chat'));
    act(() => startTour('teach-model'));
    expect(window.location.hash).toContain('#/features?');
    rerender(view('features'));
    const row = anchor('unused', { left: 200, top: 200, width: 600, height: 48 });
    delete row.dataset.guide;
    row.dataset.navTarget = 'set-plugins.light_ai';
    await waitFor(() => expect(card()).not.toBeNull(), { timeout: 3000 });
    expect(card()?.getAttribute('data-guide-card')).toBe('teach-model');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(card()).toBeNull();
    expect(mark).not.toHaveBeenCalled();
    window.location.hash = '';
  });

  it('keeps running on the page a step’s `at` goes to', async () => {
    window.location.hash = '#/chat';
    vi.spyOn(getBridge().guide, 'state').mockResolvedValue({ seen: ['home', 'chat', 'settings'] });
    const view = (page: string) => (
      <QueryClientProvider client={new QueryClient()}>
        <GuideLayer page={page} still={false} demo={null} />
      </QueryClientProvider>
    );
    const { rerender } = render(view('chat'));
    act(() => startTour('teach-model'));
    rerender(view('features'));
    const row = anchor('unused', { left: 200, top: 200, width: 600, height: 48 });
    delete row.dataset.guide;
    row.dataset.navTarget = 'set-plugins.light_ai';
    await waitFor(() => expect(card()).not.toBeNull(), { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(window.location.hash).toContain('#/settings?group=kernel&item=kcur');
    row.dataset.navTarget = 'set-kcur';
    rerender(view('settings'));
    await waitFor(() => expect(card()?.textContent).toContain('2/3'));
    window.location.hash = '';
  });
});

describe('Esc', () => {
  it('skips the tour that opened by itself and marks it seen', async () => {
    anchor('chat-composer', { left: 300, top: 600, width: 600, height: 80 });
    vi.spyOn(getBridge().guide, 'state').mockResolvedValue({ seen: ['home'] });
    const mark = vi.spyOn(getBridge().guide, 'mark');
    render(
      <QueryClientProvider client={new QueryClient()}>
        <GuideLayer page="chat" still={false} demo={null} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(card()).not.toBeNull(), { timeout: 3000 });
    // The page's other targets are not on screen: this step is the last, and focus is on its 完成.
    expect(document.activeElement?.textContent).toContain('完成');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(card()).toBeNull();
    expect(mark).toHaveBeenCalledWith('chat');
  });
});

describe('{key:…}', () => {
  it('shows the key saved for the setting, as the 快捷键 page writes it, and 快捷键 when none is set', () => {
    expect(fillKeys('按住 {key:hk_ptt} 说话', { hk_ptt: '右⌥' })).toBe('按住 右⌥ 说话');
    expect(fillKeys('按 {key:hk_quick}', { hk_quick: '' })).toBe('按 快捷键');
  });

  it('a step shows its text with the key filled in', () => {
    anchor('here');
    render(<GuideRun tour={{ id: 'k', page: 'chat', kind: 'weak', steps: [{ target: 'here', speaker: 'tip', text: '按住 {key:hk_ptt} 说话' }] }} saved={{ hk_ptt: '⌃⌥V' }} her={her} voice={null} onEnd={() => {}} />);
    expect(card()?.textContent).toContain('按住 ⌃⌥V 说话');
  });
});
