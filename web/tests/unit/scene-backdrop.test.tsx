// The room scene under the pages: which station a page's moment picks, the shell's backdrop that draws her there (opened at the
// station, moved with `go` on another page, hidden on a page without one), and the pages' panels, which keep their plain layout
// without a scene and stand on the side away from her with one.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PreviewControl, PreviewPlacement, PreviewRoomState } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { useLivePreview } from '../../src/features/character/usePreview';
import { ChatPage } from '../../src/pages/chat/Page';
import chatStyles from '../../src/pages/chat/Chat.module.css';
import { HomePage } from '../../src/pages/home/Page';
import homeStyles from '../../src/pages/home/Home.module.css';
import { Table } from '../../src/pages/play/Table';
import playStyles from '../../src/pages/play/Page.module.css';
import { Layout } from '../../src/shell/Layout';
import { pickStation, SceneContext, type ScenePick } from '../../src/shell/scene';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';

const INN: PreviewRoomState = {
  scene: 'inn', on: false, station: null, camera: null, default: 'hall',
  stations: [
    { id: 'hall', cameras: ['main', 'wide'], when: ['default'], side: 'right' },
    { id: 'greet', cameras: ['main', 'low'], when: ['greet'], side: 'left' },
    { id: 'chat', cameras: ['main', 'close'], when: ['talk'], side: 'left' },
    { id: 'read', cameras: ['main', 'wide'], when: ['rest'], side: 'left' },
    { id: 'cards', cameras: ['main'], when: ['play'], side: 'left' },
  ],
};
const pagesDir = join(dirname(fileURLToPath(import.meta.url)), '../../src/pages');
const css = (file: string) => readFileSync(join(pagesDir, file), 'utf8');
const homeCss = css('home/Home.module.css');
const chatCss = css('chat/Chat.module.css');
const playCss = css('play/Page.module.css');
const NONE: PreviewRoomState = { scene: null, on: false, station: null, camera: null, default: null, stations: [] };

describe('pickStation', () => {
  it('takes the first station whose when holds the moment, through its first camera', () => {
    expect(pickStation(INN, 'talk')).toEqual({ station: 'chat', camera: 'main', side: 'left' });
    expect(pickStation(INN, 'play')).toEqual({ station: 'cards', camera: 'main', side: 'left' });
  });

  it('falls to the room\'s default station when no station suits the moment', () => {
    const noGreet = { ...INN, stations: INN.stations.filter((s) => s.id !== 'greet') };
    expect(pickStation(noGreet, 'greet')).toEqual({ station: 'hall', camera: 'main', side: 'right' });
  });

  it('is null without a room scene or before the shell answers', () => {
    expect(pickStation(NONE, 'default')).toBeNull();
    expect(pickStation(null, 'default')).toBeNull();
  });
});

describe('the shell\'s scene backdrop', () => {
  let state: PreviewRoomState;
  let show: Mock<(at: PreviewPlacement) => Promise<boolean>>;
  let hide: Mock<() => Promise<void>>;
  let control: Mock<(c: PreviewControl) => Promise<void>>;
  /** `<main>`'s width, and the ResizeObserver callbacks a resize fires. */
  let width: number;
  let observed: Set<ResizeObserverCallback>;
  const resize = (w: number) =>
    act(() => {
      width = w;
      observed.forEach((cb) => cb([], {} as ResizeObserver));
    });

  beforeEach(() => {
    stubMatchMedia();
    width = 1385;
    observed = new Set();
    vi.stubGlobal('ResizeObserver', class {
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe() {
        observed.add(this.cb);
      }
      unobserve() {}
      disconnect() {
        observed.delete(this.cb);
      }
    });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return this.tagName === 'MAIN' ? width : 0;
    });
    state = INN;
    show = vi.fn(async (at: PreviewPlacement) => {
      state = { ...state, on: !!at.room, station: at.room?.station ?? 'hall', camera: at.room?.camera ?? 'main' };
      return true;
    });
    hide = vi.fn(async () => {
      state = { ...state, on: false };
    });
    control = vi.fn(async (c: PreviewControl) => {
      if (c.op === 'station') state = { ...state, station: c.station, camera: c.camera ?? 'main' };
    });
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, preview: { ...bridge.avatar.preview, show, hide, control, room: async () => state } } };
    // Inside jsdom's 1024×768 window: a rect past it would count as cut off.
    const full = { x: 0, y: 0, width: 960, height: 540, top: 0, left: 0, right: 960, bottom: 540, toJSON: () => ({}) } as DOMRect;
    const none = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scene-backdrop') || this.hasAttribute('data-own-stage') ? full : none;
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete window.agenticComplex;
  });

  /** The character page's own stage: it draws her in the room through the same live preview. */
  function OwnStage() {
    const [el, setEl] = useState<HTMLDivElement | null>(null);
    useLivePreview(el, { character: 'endministrator', action: undefined, blocked: false, room: {} });
    return <div ref={setEl} data-own-stage="" data-preview-layer="" />;
  }

  function mount(path: string, own?: { stage?: boolean; loading?: () => Promise<void> }) {
    const root = createRootRoute({ component: Layout });
    // The pages themselves stay out: the backdrop is the shell's.
    const pages = ['/home', '/chat', '/play', '/character', '/settings'].map((p) =>
      createRoute({
        getParentRoute: () => root,
        path: p,
        component: own?.stage && p === '/character' ? OwnStage : () => null,
        ...(own?.loading && p !== '/character' ? { beforeLoad: own.loading } : {}),
      }),
    );
    const router = createRouter({ routeTree: root.addChildren(pages), history: createMemoryHistory({ initialEntries: [path] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return router;
  }
  const backdrop = () => document.querySelector<HTMLElement>('[data-scene-backdrop]');

  it('opens the preview in the room at the page\'s station, under the page', async () => {
    mount('/home');
    await waitFor(() => expect(show).toHaveBeenCalledWith({ x: 0, y: 0, w: 960, h: 540, room: { station: 'hall', camera: 'main' } }));
    expect(backdrop()?.dataset.side).toBe('right');
    expect(backdrop()?.hasAttribute('data-preview-layer')).toBe(true);
    expect(document.querySelector('main')?.hasAttribute('data-scene')).toBe(true);
  });

  it('moves her with go on another scene page instead of showing again', async () => {
    const router = mount('/home');
    await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    await act(() => router.navigate({ to: '/chat' }));
    await waitFor(() => expect(control).toHaveBeenCalledWith({ op: 'station', station: 'chat', camera: 'main' }));
    await waitFor(() => expect(backdrop()?.dataset.side).toBe('left'));
    expect(show).toHaveBeenCalledTimes(1);
    expect(hide).not.toHaveBeenCalled();
  });

  it('hides the preview on a page without a scene', async () => {
    const router = mount('/play');
    await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    await act(() => router.navigate({ to: '/settings' }));
    await waitFor(() => expect(hide).toHaveBeenCalled());
    expect(backdrop()).toBeNull();
  });

  it('lays nothing and shows nothing without a room scene', async () => {
    state = NONE;
    mount('/home');
    await screen.findByRole('group', { name: /时钟|clock/i }).catch(() => null);
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(backdrop()).toBeNull();
    expect(document.querySelector('main')?.hasAttribute('data-scene')).toBe(false);
    expect(show).not.toHaveBeenCalled();
  });

  it('lays no scene under home in a window too narrow for the face and her', async () => {
    width = 900;
    mount('/home');
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(backdrop()).toBeNull();
    expect(document.querySelector('main')?.hasAttribute('data-scene')).toBe(false);
    expect(show).not.toHaveBeenCalled();
  });

  it('lays the scene under home from its least width up', async () => {
    width = 1280;
    mount('/home');
    await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(backdrop()).not.toBeNull();
    expect(document.querySelector('main')?.hasAttribute('data-scene')).toBe(true);
  });

  it('takes the scene away and back as the window narrows and widens', async () => {
    mount('/home');
    await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    await resize(1000);
    await waitFor(() => expect(hide).toHaveBeenCalled());
    expect(backdrop()).toBeNull();
    expect(document.querySelector('main')?.hasAttribute('data-scene')).toBe(false);
    await resize(1385);
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(backdrop()).not.toBeNull();
  });

  it('keeps the scene under chat in a narrow window', async () => {
    width = 900;
    mount('/chat');
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({ room: { station: 'chat', camera: 'main' } })));
    expect(backdrop()?.dataset.side).toBe('left');
    expect(document.querySelector('main')?.hasAttribute('data-scene')).toBe(true);
  });

  it('leaves the character page\'s stage to draw the room itself', async () => {
    mount('/character');
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(backdrop()).toBeNull();
  });

  it('keeps the room shown when the character page\'s stage leaves after the next page\'s backdrop showed it', async () => {
    // The next page loads a while: the shell already lays its backdrop while the character page is still mounted.
    let loaded = () => {};
    const router = mount('/character', { stage: true, loading: () => new Promise<void>((r) => (loaded = r)) });
    await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    let navigated: Promise<void> = Promise.resolve();
    await act(async () => {
      navigated = router.navigate({ to: '/play' });
    });
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(backdrop()).not.toBeNull();
    await act(async () => {
      loaded();
      await navigated;
    });
    await waitFor(() => expect(document.querySelector('[data-own-stage]')).toBeNull());
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(state.on).toBe(true);
  });
});

describe('the pages over a room scene', () => {
  const CHAT: ScenePick = { station: 'chat', camera: 'main', side: 'left' };
  const HALL: ScenePick = { station: 'hall', camera: 'main', side: 'right' };

  beforeEach(() => {
    pluginsOn();
    stubMatchMedia();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  });
  afterEach(() => {
    cleanup();
    pluginsReset();
    delete window.agenticComplex;
  });

  function inRouter(node: ReactNode, pick: ScenePick | null) {
    const root = createRootRoute({ component: () => <SceneContext.Provider value={pick}>{node}</SceneContext.Provider> });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }
  const scened = () => document.querySelectorAll('[data-scene]').length;
  const page = (id: string) =>
    waitFor(() => {
      const el = document.querySelector<HTMLElement>(`[data-page="${id}"]`);
      expect(el).not.toBeNull();
      return el!;
    });

  it('without a scene the home, chat and play roots keep their own class and carry no scene mark', async () => {
    inRouter(<HomePage />, null);
    const home = await page('home');
    expect(home.className).toBe(homeStyles.page);
    expect(scened()).toBe(0);
    cleanup();
    inRouter(<ChatPage />, null);
    const chat = await page('chat');
    expect(chat.className).toBe(chatStyles.root);
    // A wide window opens the topics, as before.
    expect(chat.hasAttribute('data-fold')).toBe(false);
    expect(scened()).toBe(0);
    cleanup();
    render(<Table game={null} onPress={() => {}} onLeave={() => {}} />);
    expect(document.querySelector('[data-page="play"]')!.className).toBe(playStyles.page);
    expect(scened()).toBe(0);
  });

  it('home puts the face on the side away from her', async () => {
    inRouter(<HomePage />, HALL);
    const home = await page('home');
    expect(home.dataset.scene).toBe('right');
    // With her on the right the face anchors at the left edge; with her on the left, at the right edge.
    expect(homeCss).toMatch(/\.page\[data-scene\] \.stage \{\s*left: var\(--ef-sp-24\);/);
    expect(homeCss).toMatch(/\.page\[data-scene='left'\] \.stage \{\s*left: auto;\s*right: var\(--ef-sp-24\);/);
  });

  it('chat folds its topics and stands topics and dialog on the side away from her', async () => {
    inRouter(<ChatPage />, CHAT);
    const chat = await page('chat');
    expect(chat.dataset.scene).toBe('left');
    expect(chat.hasAttribute('data-fold')).toBe(true);
    // Her on the left: the first column is the room's, the topics and the dialog the two after it.
    expect(chatCss).toMatch(/\.root\[data-scene='left'\] \{\s*grid-template-columns: minmax\(0, 1fr\) var\(--list-width\)/);
    expect(chatCss).toMatch(/\.root\[data-scene='left'\] > \.thread \{\s*grid-column: 3;/);
  });

  it('play stands the table on the side away from her and leaves her seat on hers', () => {
    render(
      <SceneContext.Provider value={{ station: 'cards', camera: 'main', side: 'left' }}>
        <Table game={null} onPress={() => {}} onLeave={() => {}} />
      </SceneContext.Provider>,
    );
    expect((document.querySelector('[data-page="play"]') as HTMLElement).dataset.scene).toBe('left');
    expect(playCss).toMatch(/\.page\[data-scene='left'\] > \.table \{\s*grid-area: 1 \/ 2;/);
    expect(playCss).toMatch(/\.page\[data-scene='left'\] > \.seat \{\s*grid-area: 1 \/ 1;/);
  });
});
