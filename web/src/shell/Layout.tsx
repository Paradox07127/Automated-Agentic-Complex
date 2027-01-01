import { lazy, startTransition, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Outlet, rootRouteId, useRouterState } from '@tanstack/react-router';
import { presses } from '../bridge/platformText';
import { FindKey, MODAL_ROOT_ID, overlayOpen, OverlayPortal } from '../ui';
import { useHotkeyNames } from './hotkeys';
import { DecoLayer } from '../ui/game';
import { openTaskChat } from './chatInput';
import { CmdPalette } from './CmdPalette';
import type { PluginFlipRequest } from './CmdPalette.data';
import { CommandBar } from './CommandBar';
import { ComputerUseBanner } from './ComputerUseBanner';
import { useDemo } from './demo';
import { usePageParams } from './feedback';
import { HeaderSlotContext, type FullWindowDeco } from './headerSlot';
import { bareWorkId } from '../domain/ids';
import { pageTitle, useLandingFocus } from './nav';
import { PageExit } from './pageExit';
import { getBridge, type DesktopState } from '../bridge';
import { dropRecordReads } from '../data/accessReset';
import { rereadPlugins } from '../data/agentdUp';
import { CAPABILITIES_QUERY } from '../data/capabilities';
import { SAVED_QUERY } from '../data/settings';
import { PageReads } from '../features/fix';
import { OPEN_HELP } from '../features/help';
import type { CodexOpenDetail } from '../features/codex/types';
import { GuideLayer, loadGuideRun } from '../guide/GuideLayer';
import { setRunningPlugins } from './plugins';
import { prefetchIdle, prefetchPage } from './prefetch';
import { ReportNotice } from './ReportNotice';
import { findRoute, useVisibleRoutes } from './registry';
import { ToastHost } from './toast';
import { useSystemTheme } from './useSystemTheme';
import styles from './Layout.module.css';

export const OPEN_PALETTE = 'ac:open-palette';

// The 公告 window loads on its first use, or earlier when 主页 is idle.
const loadHelp = () => import('../features/help/HelpPanel');
const HelpPanel = lazy(() => loadHelp().then((m) => ({ default: m.HelpPanel })));
const FlipHost = lazy(() => import('../pages/settings/FlipHost').then((m) => ({ default: m.FlipHost })));

let prefetched = false;
let following = false;

export function Layout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const focus = usePageParams().get('focus');
  const route = findRoute(pathname);
  // 主页 and the full-window 动作编排 editor, while it is mounted, draw their own top edge; the editor's back key goes up to 动作库, not 主页.
  const [fullWindow, setFullWindow] = useState<FullWindowDeco | null>(null);
  const bare = route?.id === 'home' || fullWindow !== null;
  const guide = route?.id === 'onboarding';
  const { theme, still } = useDemo();
  const loaded = useRouterState({ select: (s) => s.status === 'idle' });
  const [palette, setPalette] = useState(false);
  const [flip, setFlip] = useState<PluginFlipRequest | 'text' | null>(null);
  const asksText = useQuery({ ...SAVED_QUERY, select: ({ saved: s }) => (s.wintext === null || s.bgshot === null) && (s['plugins.screen_awareness'] === true || s['plugins.screen_reading'] === true) }).data;
  useEffect(() => {
    if (asksText && !guide) setFlip((f) => f ?? 'text');
  }, [asksText, guide]);
  const [help, setHelp] = useState<CodexOpenDetail | null>(null);
  const [tabs, setTabs] = useState<HTMLDivElement | null>(null);
  const [right, setRight] = useState<HTMLDivElement | null>(null);
  const [action, setAction] = useState<HTMLDivElement | null>(null);
  const [bottom, setBottom] = useState<HTMLDivElement | null>(null);
  // `route` is the next page already while <Outlet> still draws the last one, until the next has loaded.
  const outlet = useRouterState({ select: (s) => s.matches.at(-1)?.routeId === (route ? `/${route.id}` : rootRouteId) });
  const [bars, setBars] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!bars) return;
    const seen = new ResizeObserver(() => bars.parentElement?.style.setProperty('--bars-h', `${bars.offsetHeight}px`));
    seen.observe(bars);
    return () => seen.disconnect();
  }, [bars]);
  const routes = useVisibleRoutes();
  const shown = useRef(routes);
  shown.current = routes;

  const running = useQuery(CAPABILITIES_QUERY).data?.plugins;
  useEffect(() => void (running && setRunningPlugins(running)), [running]);

  useEffect(
    () =>
      getBridge().app.onRuntime((s) => {
        if (following || getBridge().surface !== 'main' || Object.keys(s.installs).length === 0) return;
        following = true;
        void import('../pages/settings/firstUse').then((m) => m.followInstalls());
      }),
    [],
  );

  // 免打扰 changed: what she does under it and what the record pages show of it are read again. So is what a plug-in switched without a
  // restart answers.
  const qc = useQueryClient();
  useEffect(() => {
    let last: DesktopState | null = null;
    return getBridge().desktop.onState((s) => {
      if (last && s.plugins.join() !== last.plugins.join()) rereadPlugins(qc);
      if (last && (s.quiet !== last.quiet || s.quietUntil !== last.quietUntil)) dropRecordReads(qc, 'quiet');
      last = s;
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

  useLandingFocus(guide || focus === null ? null : bareWorkId(focus), `${pathname}?${searchStr}`, still);
  // Focus left on the page that went away goes to the new page's name, so a screen reader says where the user is.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (loaded && (!document.activeElement || document.activeElement === document.body)) heading.current?.focus({ preventScroll: true });
  }, [route?.id, loaded]);
  const name = route ? pageTitle(route.id) : null;
  useEffect(() => {
    if (name) document.title = `${name} — Agentic Complex`;
  }, [name]);
  const themeNow = useSystemTheme(theme);
  // The edge ornaments: ink on paper and on 角色's light stage, white on dark grounds; 主页 draws its own watch face and 信箱 its
  // own mailbox marks. 角色's rail and 功能's panel run along the right edge, so their screens have no right edge mark or lattice.
  const stage = route?.id === 'character';
  const panel = stage || route?.id === 'features';
  const lattice = route?.lattice !== false;
  const ornate = route?.id !== 'home' && route?.id !== 'inbox';
  const tone = fullWindow !== 'dark' && !guide && (themeNow === 'light' || stage) ? 'paper' : 'dark';
  const slot = useMemo(
    () => ({ tabs, right, action, bottom, bars, fullWindow: setFullWindow, deco: ornate ? { tone, panel, lattice } as const : null }),
    [tabs, right, action, bottom, bars, ornate, tone, panel, lattice],
  );

  // The 公告 window listens itself once it is mounted.
  useEffect(() => {
    if (help) return;
    const onHelp = (ev: Event) => startTransition(() => setHelp((ev as CustomEvent<CodexOpenDetail | undefined>).detail ?? {}));
    window.addEventListener(OPEN_HELP, onHelp);
    return () => window.removeEventListener(OPEN_HELP, onHelp);
  }, [help]);

  const names = useHotkeyNames();
  const home = route?.id === 'home';
  useEffect(() => {
    if (!home || !loaded || prefetched) return;
    prefetched = true;
    void prefetchIdle([loadHelp, loadGuideRun, ...shown.current.filter((r) => r.id !== 'home').map((r) => () => prefetchPage(r))]);
  }, [home, loaded]);

  useEffect(() => {
    if (guide) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      // An open dialog or sheet keeps ⌘K: the palette would open under it and take its keys.
      if (presses(e, names.hk_cmdk)) {
        e.preventDefault();
        setPalette((p) => !p && !overlayOpen());
        return;
      }
      // The palette handles ⌘N first, and an open dialog or sheet keeps it. The shell's menu has the pages' keys.
      if (presses(e, names.hk_new) && !e.defaultPrevented) {
        e.preventDefault();
        if (overlayOpen()) return;
        setPalette(false);
        openTaskChat();
      }
    };
    const onOpen = () => setPalette(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_PALETTE, onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_PALETTE, onOpen);
    };
  }, [guide, names]);

  const underTop = !bare && route?.underTop;

  return (
    <HeaderSlotContext.Provider value={slot}>
      {/* 首次设置 is dark in either theme, its top and ornaments with it. */}
      <div className={styles.window} data-bare={bare || undefined} data-guide={guide || undefined} data-theme={guide ? 'dark' : undefined}>
        {route?.id === 'home' && <div className={styles.drag} aria-hidden="true" />}
        <div className={styles.shell}>
          <main className={styles.main} data-route-id={route?.id ?? 'not-found'} data-under-top={underTop || undefined}>
            {route && !guide && (
              <h1 ref={heading} className={styles.pageTitle} tabIndex={-1} data-page-title="">
                {pageTitle(route.id)}
              </h1>
            )}
            {slot.deco && <DecoLayer {...slot.deco} />}
            {!guide && <ComputerUseBanner />}
            <div ref={setBars} className={styles.bars} data-slot="bars" />
            <div className={styles.content} data-shell="content">
              <PageReads page={route?.id}>
                <FindKey value={names.hk_find ?? ''}>
                  <PageExit id={route?.id ?? 'not-found'} underTop={!!underTop}>
                    {outlet && <Outlet />}
                  </PageExit>
                </FindKey>
              </PageReads>
            </div>
            <div ref={setBottom} className={styles.bottomBar} data-shell="bottom-bar" data-slot="bottom" />
          </main>
          {palette && (
            <OverlayPortal>
              <CmdPalette routes={routes} onClose={() => setPalette(false)} onFlip={(f) => startTransition(() => setFlip(f))} />
            </OverlayPortal>
          )}
          {flip && <FlipHost request={flip} />}
        </div>
        {!bare && <CommandBar routes={routes} activeId={route?.id} title={route ? pageTitle(route.id) : ''} tabsRef={setTabs} rightRef={setRight} actionRef={setAction} onSearch={() => setPalette(true)} />}
      </div>
      {!guide && <GuideLayer page={route?.id} still={still} />}
      {!guide && <ReportNotice />}
      {help && <HelpPanel page={route?.id} initialDetail={help} />}
      <div id={MODAL_ROOT_ID} className={styles.modalRoot} />
      <ToastHost />
    </HeaderSlotContext.Provider>
  );
}
