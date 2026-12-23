import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Outlet, useRouterState } from '@tanstack/react-router';
import { MODAL_ROOT_ID, overlayOpen } from '../ui';
import { DecoLayer } from '../ui/game';
import { CmdPalette, openTaskEditor } from './CmdPalette';
import { CommandBar, topLook } from './CommandBar';
import { COMPUTER_USE_DEMO, ComputerUseBanner } from './ComputerUseBanner';
import { useDemo } from './demo';
import { usePageParams } from './feedback';
import { HeaderSlotContext, type FullWindowDeco } from './headerSlot';
import { navigate, pageTitle, useLandingFocus, type PageId } from './nav';
import { PageExit } from './pageExit';
import { getBridge } from '../bridge';
import type { CapabilitiesResponse } from '../bridge/agentd-routes.generated';
import { dropRecordReads } from '../data/accessReset';
import { failureText } from '../domain/errorText';
import { OPEN_HELP } from '../features/help';
import type { CodexOpenDetail } from '../features/codex/types';
import { GuideLayer, loadGuideRun } from '../guide/GuideLayer';
import { getPlugins, setCapabilitiesFailure, setRunningPlugins } from './plugins';
import { pageLoads, prefetchable, prefetchIdle, prefetchPage } from './prefetch';
import { findRoute, useVisibleRoutes } from './registry';
import { ToastHost } from './toast';
import { useSystemTheme } from './useSystemTheme';
import styles from './Layout.module.css';

/** Window event a page dispatches to open the ⌘K palette. */
export const OPEN_PALETTE = 'ac:open-palette';

// The 公告 window loads on its first use, or earlier when 主页 is idle.
const loadHelp = () => import('../features/help/HelpPanel');
const HelpPanel = lazy(() => loadHelp().then((m) => ({ default: m.HelpPanel })));

/** Pages whose own ground (设置's frost, 功能's canvas, 记忆's paper, 任务's and 简报's sheets, 信箱's grey) starts at the window's top edge,
 *  under the top, as 角色's stage does: the top has no band of its own. */
const UNDER_TOP = new Set(['settings', 'features', 'memory', 'tasks', 'overview', 'inbox']);
const NO_LATTICE = new Set(['onboarding', 'chat', 'settings', 'diag']);

/** Set once 主页 has started loading the rest of the code ahead. */
let prefetched = false;

export function Layout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const focus = usePageParams().get('focus');
  const route = findRoute(pathname);
  // 主页 and the full-window 动作编排 editor, while it is mounted, draw their own top edge; the editor's back key goes up to 动作库, not 主页.
  const [fullWindow, setFullWindow] = useState<FullWindowDeco | null>(null);
  const bare = route?.id === 'home' || fullWindow !== null;
  const guide = route?.id === 'onboarding';
  const { theme, still, demo } = useDemo();
  const loaded = useRouterState({ select: (s) => s.status === 'idle' });
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState<CodexOpenDetail | null>(null);
  const [tabs, setTabs] = useState<HTMLDivElement | null>(null);
  const [right, setRight] = useState<HTMLDivElement | null>(null);
  const [action, setAction] = useState<HTMLDivElement | null>(null);
  const [bottom, setBottom] = useState<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const routes = useVisibleRoutes();
  const shown = useRef(routes);
  shown.current = routes;

  // Running plug-in switches from agentd `/capabilities`, refreshed on startup, reconnect, or restart.
  useEffect(() => {
    const bridge = getBridge();
    let live = true;
    // Only the newest read counts: a reply from before a restart can land after the new agentd's.
    let latest = 0;
    let wasUp = false;
    let lastPid: number | null = null;
    const refresh = () => {
      const mine = ++latest;
      // While agentd is still starting a failed read says nothing: it is read again once agentd is up.
      const failed = (reason: string) => {
        if (live && mine === latest) setCapabilitiesFailure(wasUp ? { reason, retry: refresh } : null);
      };
      void bridge.agentd.request<CapabilitiesResponse>('GET', '/capabilities').then(
        (r) => {
          if (!live || mine !== latest) return;
          if (r.status < 200 || r.status >= 300) return failed(failureText({ status: r.status, code: r.error?.code ?? null, detail: r.error?.detail ?? null, body: r.body }).text);
          if (r.body?.plugins) setRunningPlugins(r.body.plugins);
          setCapabilitiesFailure(null);
        },
        (e) => {
          console.error('capabilities refresh failed', e);
          failed(failureText({ status: 0 }).text);
        },
      );
    };
    refresh();
    const offRuntime = bridge.app.onRuntime((s) => {
      const up = s.processes.agentd.state === 'running' || s.processes.agentd.state === 'external';
      const pid = s.processes.agentd.pid;
      if (up && (!wasUp || pid !== lastPid)) refresh();
      if (!up) setCapabilitiesFailure(null);
      wasUp = up;
      lastPid = pid;
    });
    return () => {
      live = false;
      offRuntime();
      setCapabilitiesFailure(null);
    };
  }, []);

  // Quiet, 开会 and the pause changed on her wheel, in search or from the menu bar: the overview's role read (useOverview),
  // whose `/diag/state` says what she does under them, is read again. A read still out may hold the old state, and a first one would be joined
  // rather than started again, so it is dropped first. A pause also changes what the record pages show of it.
  const qc = useQueryClient();
  useEffect(() => {
    let last: string | null = null;
    let paused: number | null | undefined;
    const role = { predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey[0] === 'overview' && q.queryKey[2] === 'role' };
    return getBridge().desktop.onState((s) => {
      if (paused !== undefined && (s.pausedUntil ?? null) !== paused) dropRecordReads(qc);
      paused = s.pausedUntil ?? null;
      const now = JSON.stringify([s.quietUntil, s.meeting === true, s.pausedUntil ?? null]);
      if (last !== null && now !== last) void qc.cancelQueries(role).then(() => qc.invalidateQueries(role));
      last = now;
    });
  }, [qc]);

  // Key hints (html[data-keys]) show only while ⌘ or Ctrl is held.
  useEffect(() => {
    const set = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey) document.documentElement.dataset.keys = '';
      else delete document.documentElement.dataset.keys;
    };
    const clear = () => delete document.documentElement.dataset.keys;
    window.addEventListener('keydown', set);
    window.addEventListener('keyup', set);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('keydown', set);
      window.removeEventListener('keyup', set);
      window.removeEventListener('blur', clear);
    };
  }, []);

  useLandingFocus(guide ? null : focus, `${pathname}?${searchStr}`, still);
  // Focus left on the page that went away goes to the new page's name, so a screen reader says where the user is.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (loaded && (!document.activeElement || document.activeElement === document.body)) heading.current?.focus({ preventScroll: true });
  }, [route?.id, loaded]);
  const name = route ? pageTitle(route) : null;
  useEffect(() => {
    if (name) document.title = `${name} — Agentic Complex`;
  }, [name]);
  const themeNow = useSystemTheme(theme);
  // The edge ornaments: ink on paper and on 角色's light stage, white on dark grounds; 主页 draws its own watch face and 信箱 its
  // own mailbox marks. 角色's rail and 功能's panel run along the right edge, so their screens have no right edge mark or lattice;
  // the half-clear boxes of the pages in NO_LATTICE reach its corner and would show it through.
  const stage = route?.id === 'character';
  const panel = stage || route?.id === 'features';
  const lattice = !NO_LATTICE.has(route?.id ?? '');
  const ornate = route?.id !== 'home' && route?.id !== 'inbox';
  const tone = fullWindow !== 'dark' && !guide && (themeNow === 'light' || stage) ? 'paper' : 'dark';
  const slot = useMemo(
    () => ({ tabs, right, action, bottom, fullWindow: setFullWindow, deco: ornate ? { tone, panel, lattice } as const : null }),
    [tabs, right, action, bottom, ornate, tone, panel, lattice],
  );
  // Reduce Motion and Reduce Transparency come from the tokens' media queries.

  useEffect(() => {
    document.documentElement.classList.toggle('still', still);
  }, [still]);

  useEffect(() => setPalette(demo === 'palette'), [demo]);

  // The 公告 window listens itself once it is mounted.
  useEffect(() => {
    if (help) return;
    const onHelp = (ev: Event) => setHelp((ev as CustomEvent<CodexOpenDetail | undefined>).detail ?? {});
    window.addEventListener(OPEN_HELP, onHelp);
    return () => window.removeEventListener(OPEN_HELP, onHelp);
  }, [help]);

  // On 主页, once it has loaded: the panels' code and each open page's chunk while idle, and a page's chunk under the pointer.
  const home = route?.id === 'home';
  useEffect(() => {
    if (!home || !loaded || prefetched) return;
    prefetched = true;
    void prefetchIdle([loadHelp, loadGuideRun, ...pageLoads(shown.current, 'home', getPlugins)]);
  }, [home, loaded]);
  useEffect(() => {
    const box = content.current;
    if (!home || !box) return;
    const onOver = (e: PointerEvent) => {
      const label = (e.target as Element).closest('button')?.getAttribute('aria-label');
      const r = label ? shown.current.find((x) => pageTitle(x) === label) : undefined;
      if (r && prefetchable(r, getPlugins())) void prefetchPage(r);
    };
    box.addEventListener('pointerover', onOver);
    return () => box.removeEventListener('pointerover', onOver);
  }, [home]);

  useEffect(() => {
    if (guide) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      // An open dialog or sheet keeps ⌘K: the palette would open under it and take its keys.
      if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p && !overlayOpen());
        return;
      }
      // ⌘N 派发任务 from any page; while personal_agent cannot be used it lands on the card that fixes it on 功能. The tasks page and the
      // palette handle it first, and an open dialog or sheet keeps it.
      if (e.key.toLowerCase() === 'n') {
        if (e.defaultPrevented) return;
        e.preventDefault();
        if (overlayOpen()) return;
        setPalette(false);
        openTaskEditor();
        return;
      }
      // ⌘1–7 and ⌘, from each route's `hotkey`; a shell that reports `hotkeys` owns them in its menu.
      if (window.agenticComplex?.capabilities.hotkeys) return;
      const target = shown.current.find((r) => r.hotkey === `⌘${e.key}`);
      if (!target) return;
      e.preventDefault();
      setPalette(false);
      navigate({ page: target.id as PageId });
    };
    const onOpen = () => setPalette(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_PALETTE, onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_PALETTE, onOpen);
    };
  }, [guide]);

  const underTop = !bare && (topLook(route?.id) === 'stage' || UNDER_TOP.has(route?.id ?? ''));

  return (
    <HeaderSlotContext.Provider value={slot}>
      {/* 首次设置 is dark in either theme, its top and ornaments with it. */}
      <div className={styles.window} data-bare={bare || undefined} data-guide={guide || undefined} data-theme={guide ? 'dark' : undefined}>
        {route?.id === 'home' && <div className={styles.drag} aria-hidden="true" />}
        <div className={styles.shell}>
          <main className={styles.main} data-route-id={route?.id ?? 'not-found'} data-under-top={underTop || undefined}>
            {route && !guide && (
              <h1 ref={heading} className={styles.pageTitle} tabIndex={-1} data-page-title="">
                {pageTitle(route)}
              </h1>
            )}
            {slot.deco && <DecoLayer {...slot.deco} />}
            {!guide && <ComputerUseBanner {...(demo === 'computer-use' ? { demo: COMPUTER_USE_DEMO } : {})} />}
            <div ref={content} className={styles.content} data-shell="content">
              <PageExit host={content} id={route?.id ?? 'not-found'}>
                <Outlet />
              </PageExit>
            </div>
            <div ref={setBottom} className={styles.bottomBar} data-shell="bottom-bar" data-slot="bottom" />
          </main>
          {palette && <CmdPalette routes={routes} onClose={() => setPalette(false)} />}
        </div>
        {!bare && <CommandBar routes={routes} activeId={route?.id} title={route ? pageTitle(route) : ''} tabsRef={setTabs} rightRef={setRight} actionRef={setAction} onSearch={() => setPalette(true)} />}
      </div>
      {!guide && <GuideLayer page={route?.id} still={still} demo={demo} />}
      {help && (
        <Suspense fallback={null}>
          <HelpPanel page={route?.id} startOpen initialDetail={help} />
        </Suspense>
      )}
      <div id={MODAL_ROOT_ID} className={styles.modalRoot} />
      <ToastHost />
    </HeaderSlotContext.Provider>
  );
}
