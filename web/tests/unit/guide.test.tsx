import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { canOpen } from '../../src/guide/engine';
import { GuideRun, WAIT_MS } from '../../src/guide/GuideRun';
import guideStyles from '../../src/guide/Guide.module.css';
import { TOURS, type GuideTour } from '../../src/guide/tours';
import { GuideLayer, REPLAY_GUIDE, startTour } from '../../src/guide/GuideLayer';
import { FeaturesPage } from '../../src/pages/features/Page';
import { toast } from '../../src/shell/toast';
import { Dialog } from '../../src/ui';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { FakeAudio } from './fakeAudio';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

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

  it('leaves Esc to a dialog opened over the page while it runs', () => {
    const onEnd = vi.fn();
    const onClose = vi.fn();
    render(<GuideRun tour={{ ...tour, steps: tour.steps.slice(2) }} saved={{}} her={her} voice={null} onEnd={onEnd} />);
    render(<Dialog open title="删除角色？" onClose={onClose} />);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('stops measuring while its card is left alone, follows the target once the page scrolls, and a step without a target asks for no frames', async () => {
    const box = { left: 100, top: 120, width: 80, height: 32 };
    anchor('here', box);
    const frames = vi.spyOn(window, 'requestAnimationFrame');
    const ring = () => document.querySelector<HTMLElement>('[data-guide-layer] [data-shape]');
    render(<GuideRun tour={tour} saved={{}} her={her} voice={null} onEnd={() => {}} />);
    await new Promise((r) => setTimeout(r, 400));
    const settled = frames.mock.calls.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(frames.mock.calls.length).toBe(settled);
    box.top = 260;
    fireEvent.scroll(document);
    await waitFor(() => expect(ring()?.style.top).toBe('254px'));
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(card()?.textContent).toContain('最后一句');
    const herStep = frames.mock.calls.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(frames.mock.calls.length).toBe(herStep);
  });

  it('breathes its frame a few rounds at each step, then holds it lit, so a card left open draws no more frames', () => {
    // The module's own rules, under the class names the test build gives them.
    const css = readFileSync(join(process.cwd(), 'src/guide/Guide.module.css'), 'utf8')
      .replace(/\.(ring|hand)\b/g, (_, k: 'ring' | 'hand') => `.${guideStyles[k]}`)
      .replace(/:global\(([^)]*)\)/g, '$1');
    const sheet = document.head.appendChild(document.createElement('style'));
    sheet.textContent = css;
    try {
      anchor('here');
      anchor('there', { left: 300, top: 200, width: 120, height: 40 });
      const steps = [{ target: 'here', speaker: 'tip', text: '第一步' }, { target: 'there', speaker: 'tip', text: '第二步' }] as const;
      render(<GuideRun tour={{ ...tour, steps: [...steps] }} saved={{}} her={her} voice={null} onEnd={() => {}} />);
      const ring = () => document.querySelector<HTMLElement>('[data-guide-layer] [data-shape]')!;
      const glow = [...sheet.sheet!.cssRules].filter(
        (r): r is CSSStyleRule => r instanceof CSSStyleRule && r.selectorText.endsWith('::after') && ring().matches(r.selectorText.replace(/::after$/, '')),
      );
      const breath = glow.map((r) => r.style.getPropertyValue('animation')).filter((a) => /\bbreathe\b/.test(a));
      expect(breath).toHaveLength(1);
      expect(breath[0]).not.toMatch(/\binfinite\b/);
      const first = ring();
      fireEvent.click(screen.getByRole('button', { name: '下一步' }));
      expect(card()?.textContent).toContain('第二步');
      // A new frame element: the next step's target breathes again.
      expect(ring()).not.toBe(first);
    } finally {
      sheet.remove();
    }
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
    // The count starts at the step it opened at.
    expect(screen.getByText(`1/${teach.steps.length - 2}`)).toBeTruthy();
  });

  it('shows its title only at the step it opened at, also once that step\'s target has left the page', () => {
    const here = anchor('here');
    anchor('later', { left: 400, top: 300, width: 120, height: 32 });
    here.addEventListener('click', () => here.remove());
    render(<GuideRun tour={{ ...tour, steps: [{ target: 'here', speaker: 'tip', text: '一' }, { target: 'later', speaker: 'tip', text: '二' }] }} saved={{}} her={her} voice={null} onEnd={() => {}} />);
    expect(screen.getByText('按住说话')).toBeTruthy();
    fireEvent.click(here);
    expect(card()?.textContent).toContain('二');
    expect(screen.queryByText('按住说话')).toBeNull();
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

  it('reads each new step out through one live region that stays mounted, without the step count', () => {
    render(<GuideRun tour={{ ...tour, steps: tour.steps.map((s) => ({ ...s, next: true })) }} saved={{}} her={her} voice={null} onEnd={() => {}} />);
    const live = card()!.querySelector('[aria-live]')!;
    expect(live.textContent).toBe('第一步');
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(card()!.querySelector('[aria-live]')).toBe(live);
    expect(live.textContent).toBe('第二步');
    expect(screen.getByText('2/2').closest('[aria-hidden="true"]')).not.toBeNull();
  });
});

describe('GuideLayer', () => {
  beforeEach(() => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    vi.mocked(toast).mockReset();
  });
  afterEach(() => {
    delete window.agenticComplex;
  });

  const layer = (page: string) =>
    render(
      <QueryClientProvider client={createQueryClient()}>
        <GuideLayer page={page} still={false} demo={null} />
      </QueryClientProvider>,
    );

  it('says no tour is available when 带我用 names a tour that does not exist', () => {
    layer('chat');
    startTour('teach-nothing');
    expect(toast).toHaveBeenCalledWith('当前页面没有可展示的导览内容', { severity: 'warning' });
  });

  it('says the tour may open again when marking it seen fails, and logs a narrator that failed', async () => {
    const bridge = window.agenticComplex!;
    bridge.guide.mark = () => Promise.reject(new Error('disk full'));
    const lost = new Error('avatar gone');
    vi.spyOn(bridge.avatar, 'state').mockRejectedValue(lost);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const id of ['home-pages', 'home-tools', 'home-notice']) anchor(id);
    layer('home');
    window.dispatchEvent(new Event(REPLAY_GUIDE));
    fireEvent.click(await screen.findByRole('button', { name: '跳过' }, { timeout: 3000 }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('没能记下你已看过这段导览，下次进入本页时它可能再次出现，届时点「跳过」即可关闭', { severity: 'warning' }));
    expect(warn).toHaveBeenCalledWith('guide narrator failed', lost);
  });

  it('looks for it again only after the page changed, and opens once it shows', async () => {
    const bridge = createFakeBridge({ surface: 'main' });
    bridge.guide.state = async () => ({ seen: [] });
    window.agenticComplex = bridge;
    const looks = vi.spyOn(document, 'querySelectorAll');
    render(
      <QueryClientProvider client={createQueryClient()}>
        <GuideLayer page="chat" still={false} demo={null} />
      </QueryClientProvider>,
    );
    await new Promise((r) => setTimeout(r, 900));
    const first = looks.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 1600));
    expect(looks.mock.calls.length).toBe(first);
    anchor('chat-composer');
    expect(await screen.findByRole('dialog', {}, { timeout: 1500 })).toBeTruthy();
  }, 10_000);
});

describe('a feature tour on the features board', () => {
  const KEY = { left: 600, top: 500, width: 180, height: 40 };
  const PICKER = { left: 40, top: 300, width: 400, height: 120 };
  const PAGE = { left: 0, top: 0, width: 800, height: 600 };
  const teach = TOURS.find((t) => t.id === 'teach-voice')!;
  const ring = () => document.querySelector<HTMLElement>('[data-guide-layer] [data-shape]');
  const framed = (b: typeof KEY) => ({ left: `${b.left - 6}px`, top: `${b.top - 6}px`, width: `${b.width + 12}px`, height: `${b.height + 12}px` });
  const ringBox = () => ({ left: ring()?.style.left, top: ring()?.style.top, width: ring()?.style.width, height: ring()?.style.height });

  beforeEach(() => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    // The detail's switch key or the list card's switch, the voice service picker, and everything else as large as the page.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const sw = (this.querySelector('button') && /^(开启|关闭)$/.test(this.textContent ?? '')) || (this.childElementCount === 1 && this.firstElementChild!.matches('[role="switch"]'));
      const b = sw ? KEY : this.matches('[data-nav-target="set-voiceProvider"]') ? PICKER : PAGE;
      return { ...b, x: b.left, y: b.top, right: b.left + b.width, bottom: b.top + b.height, toJSON: () => b } as DOMRect;
    });
  });
  afterEach(() => {
    pluginsReset();
    delete window.agenticComplex;
    window.location.hash = '';
  });

  async function board(search = `item=${(teach.start as { item: string }).item}`) {
    await pluginsSaved();
    const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [`/?still=1&${search}`] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    // The details show in the board's side panel; the list view has a card per feature.
    return screen.findByRole(search.startsWith('item=') ? 'complementary' : 'group', search.startsWith('item=') ? {} : { name: '语音' });
  }

  it('frames only an off feature\'s switch, offers no 下一步, and moves on once turning it on is saved', async () => {
    setPlugins({ [pluginKey('voice')]: false });
    const panel = await board();
    const bridge = window.agenticComplex!;
    const save = bridge.settings.save;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    bridge.settings.save = async (changes) => {
      await held;
      return save(changes);
    };
    const onEnd = vi.fn();
    render(<GuideRun tour={teach} saved={{}} her={her} voice={null} onEnd={onEnd} />);
    await waitFor(() => expect(ringBox()).toEqual(framed(KEY)));
    expect(screen.queryByRole('button', { name: '下一步' })).toBeNull();
    fireEvent.click(panel.querySelector('p')!);
    expect(card()?.textContent).toContain(teach.steps[0]!.text);
    fireEvent.click(within(panel).getByRole('button', { name: '开启' }));
    await new Promise((r) => setTimeout(r, WAIT_MS + 300));
    expect(onEnd).not.toHaveBeenCalled();
    expect(card()?.textContent).toContain(teach.steps[0]!.text);
    release();
    await waitFor(() => expect(card()?.textContent).toContain(teach.steps[1]!.text), { timeout: WAIT_MS });
    expect(onEnd).not.toHaveBeenCalled();
  }, 10_000);

  it('frames the voice service picker at its second step', async () => {
    pluginsOn('voice');
    await board();
    render(<GuideRun tour={teach} saved={{}} her={her} voice={null} onEnd={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '下一步' }));
    await waitFor(() => expect(ringBox()).toEqual(framed(PICKER)));
  });

  it('frames only the feature\'s switch in the list view too', async () => {
    setPlugins({ [pluginKey('voice')]: false });
    await board('view=list');
    render(<GuideRun tour={{ ...teach, steps: teach.steps.slice(0, 1) }} saved={{}} her={her} voice={null} onEnd={() => {}} />);
    await waitFor(() => expect(ringBox()).toEqual(framed(KEY)));
  });
});
