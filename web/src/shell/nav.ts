import { useEffect } from 'react';
import { useRouterState, type AnyRouter } from '@tanstack/react-router';
import i18next from '../i18n';
import type { BriefTab } from '../domain/pageTabs';
import { hashQuery } from '../ui/pageQuery';

/** Where a jump lands; `focus` is the landing's `data-nav-target`, derived from the selection without one. */
export type NavTarget =
  | {
      page: 'overview';
      tab?: BriefTab;
      /** A pending item's id: flashes its decision row. */
      sel?: string;
      /** Episode id, `id@YYYY-MM-DD` for another day. */
      ep?: string;
      /** The day shown, `YYYY-MM-DD`; today when absent or past the history kept. */
      date?: string;
      /** A work session id: its summary opens over the 时段 timeline of `date`. */
      sum?: string;
      focus?: string;
    }
  | { page: 'chat'; conv?: string; turn?: string; focus?: string }
  | {
      page: 'memory';
      view?: 'about' | 'projects' | 'activity';
      ep?: string;
      /** Fact id; opens 档案 (`view: 'about'`). */
      sel?: string;
      /** Source filter of 档案: agentd's source name or its short key. */
      src?: string;
      /** Character id: 档案 shows only her own facts (`GET /memory?owner=`). */
      owner?: string;
      focus?: string;
    }
  | { page: 'home'; focus?: string }
  /** 消息, or with `tab` 更新; `sel`: a release's tag, opens that mail. */
  | { page: 'inbox'; tab?: 'updates'; sel?: string; focus?: string }
  /** `pane: 'mmd'`: `sel` the dance (an `mmd_` id) to select, `view: 'mocap'` opens 视频动捕. */
  | { page: 'character'; pane?: 'motion' | 'chain' | 'look' | 'import' | 'voice' | 'manage' | 'mmd' | 'persona'; row?: string; sel?: string; view?: 'mocap' | 'generate'; focus?: string }
  | {
      page: 'diag';
      tab?: 'overview' | 'turns' | 'logs';
      /** Overview row (`agentd`, `avatar`, `voice`) or `usage` (model calls). */
      item?: string;
      /** A turn_id or trace_id: 对话轮次 opens it, the overview its error record. */
      turn?: string;
      /** 日志: the log source. */
      src?: string;
      focus?: string;
    }
  | { page: 'settings'; group?: string; item?: string; focus?: string }
  /** `item`: a plug-in switch (`plugins.<id>`) or a row its card holds; that card opens to it. */
  | { page: 'features'; item?: string; focus?: string }
  | {
      page: 'tasks';
      tab?: 'run' | 'sched' | 'done';
      /** Task id (`job:` / `task:` …) or schedule id. */
      sel?: string;
      focus?: string;
    };

export type PageId = NavTarget['page'];

export type Go = (target: NavTarget) => void;

const PAGE_NAME = {
  home: 'home',
  chat: 'chat',
  overview: 'dailyReport',
  tasks: 'tasks',
  memory: 'memory',
  character: 'operator',
  diag: 'diagnostics',
  settings: 'settings',
  features: 'features',
  inbox: 'inbox',
  onboarding: 'firstTimeSetup',
} as const;

export type RouteId = keyof typeof PAGE_NAME;

/** A page's name in the display language. */
export const pageTitle = (id: RouteId): string => i18next.t(`common:nav.${PAGE_NAME[id]}`);

/** View flags a jump keeps, so a light-theme or still screenshot session stays in that mode. */
const CARRY = ['theme', 'still'];

let router: AnyRouter | null = null;

/** Without a router (tests) `navigate` falls back to the hash. */
export function setNavRouter(r: AnyRouter): void {
  router = r;
}

function landing(t: NavTarget): string | null {
  if (t.focus) return t.focus;
  if (t.page === 'tasks' && t.sel) return `task-${t.sel}`;
  if ((t.page === 'settings' || t.page === 'features') && t.item) return `set-${t.item}`;
  if (t.page === 'diag' && t.item === 'usage') return 'diag-usage';
  if (t.page === 'diag' && t.item) return `proc-${t.item}`;
  if (t.page === 'diag' && t.turn && !t.tab) return `error-${t.turn}`;
  return null;
}

/** Hash route of a target, e.g. `/tasks?sel=t1&focus=task-t1`, carrying `theme`/`still`; the desktop stack hands it to `openMain`. */
export function navRoute(t: NavTarget): string {
  const { page, focus: _focus, ...rest } = t;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(rest)) if (v != null) q.set(k, String(v));
  const land = landing(t);
  if (land) q.set('focus', land);
  const cur = hashQuery();
  for (const k of CARRY) {
    const v = cur.get(k);
    if (v != null && !q.has(k)) q.set(k, v);
  }
  return `/${page}?${q.toString()}`;
}

export const navigate: Go = (target) => {
  const route = navRoute(target);
  if (router) void router.history.push(route);
  else window.location.hash = `#${route}`;
};

/** How long the landing frame stays before it fades; `still` keeps it for screenshots. */
const HIGHLIGHT_MS = 1200;

/** Scrolls a jump's `[data-nav-target]` into view and marks it with `data-nav-hl`; one that renders later is awaited. */
export function useLandingFocus(focus: string | null, search: string, still: boolean): void {
  useEffect(() => {
    if (!focus) return;
    const selector = `[data-nav-target="${CSS.escape(focus)}"]`;
    let el: HTMLElement | null = null;
    let fade = 0;
    const clear = () => el?.removeAttribute('data-nav-hl');
    // The leaving page's copy and the page itself, until it unmounts, can hold the same target as the landing page.
    const mark = () => {
      if (el?.isConnected && !el.closest('[data-page-exit]')) return;
      el = [...document.querySelectorAll<HTMLElement>(selector)].find((n) => !n.closest('[data-page-exit]')) ?? null;
      if (!el) return;
      el.setAttribute('data-nav-hl', '');
      el.scrollIntoView({ block: 'nearest' });
      window.clearTimeout(fade);
      if (!still) fade = window.setTimeout(clear, HIGHLIGHT_MS);
    };
    const observer = new MutationObserver(mark);
    mark();
    observer.observe(document.body, { childList: true, subtree: true });
    const giveUp = window.setTimeout(() => observer.disconnect(), 5000);
    return () => {
      observer.disconnect();
      window.clearTimeout(giveUp);
      window.clearTimeout(fade);
      clear();
    };
  }, [focus, search, still]);
}

/** Page-specific URL params (`tab`, `sel`, `item` …) as strings; the router may have parsed `1` into a number. */
export function useParam(name: string): string | null {
  return useRouterState({
    select: (s) => {
      const v = (s.location.search as Record<string, unknown>)[name];
      return v == null ? null : String(v);
    },
  });
}
