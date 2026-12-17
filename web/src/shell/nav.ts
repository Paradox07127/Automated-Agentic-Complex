import { useEffect } from 'react';
import type { AnyRouter } from '@tanstack/react-router';
import i18next from '../i18n';
import type { BriefTab } from '../domain/pageTabs';
import type { PageRoute } from './types';

/**
 * Where a jump lands: page, then the page's own selection / tab, then `focus`, the landing's `data-nav-target`
 * that the shell scrolls to and highlights. Without `focus` the landing is derived (selected task, settings row);
 * a plain page jump has none.
 */
export type NavTarget =
  | {
      page: 'overview';
      tab?: BriefTab;
      /** Task, `job:` or session id opens its detail; a pending item id flashes its decision row. */
      sel?: string;
      open?: string;
      create?: 'role' | 'code' | 'goal';
      /** Episode id, `id@YYYY-MM-DD` for another day. */
      ep?: string;
      day?: string;
      /** The day shown, `YYYY-MM-DD`; today when absent or past the history kept. */
      date?: string;
      /** A work session id: its summary opens over the 时段 timeline of `date`. */
      sum?: string;
      focus?: string;
    }
  | { page: 'chat'; conv?: string; turn?: string; focus?: string }
  | {
      page: 'memory';
      /** `pipeline` is the 管线 tab, there only in 开发者模式. */
      view?: 'about' | 'projects' | 'activity' | 'pipeline';
      ep?: string;
      /** Fact id; opens 档案 (`view: 'about'`). */
      sel?: string;
      /** Source filter of 档案: agentd's source name or its short key. */
      src?: string;
      /** Character id: 档案 shows only her own facts (`GET /memory?owner=`). */
      owner?: string;
      /** 管线: the station to open. */
      station?: 'obs' | 'interp' | 'mem' | 'store';
      /** 管线: a consolidation batch id; opens 整理 and that batch's record. */
      run?: string;
      focus?: string;
    }
  | { page: 'home'; focus?: string }
  | { page: 'play'; focus?: string }
  /** `pane: 'mmd'`: `sel` the dance (an `mmd_` id) to select, `view: 'mocap'` opens 视频动捕. */
  | { page: 'character'; pane?: 'motion' | 'chain' | 'look' | 'import' | 'voice' | 'manage' | 'mmd' | 'persona'; row?: string; sel?: string; view?: 'mocap' | 'generate'; focus?: string }
  | {
      page: 'diag';
      /** 现在: overview … state; 回看: turns … logs. */
      tab?: 'overview' | 'proc' | 'render' | 'flow' | 'state' | 'turns' | 'lanes' | 'behavior' | 'logs';
      /** Overview row (`agentd`, `avatar`, `voice`), `state` (internal state) or `usage` (model calls). */
      item?: string;
      /** 对话轮次: a turn_id or trace_id. */
      turn?: string;
      /** 对话轮次: epoch ms, picks the first turn at or after it. */
      at?: number;
      /** 日志: the log source. */
      src?: string;
      focus?: string;
    }
  /** `group: 'perm'` (the plug-in rows) lands on 功能 instead. */
  | { page: 'settings'; group?: string; item?: string; focus?: string }
  /** `item`: a plug-in switch (`plugins.<id>`) or a row its card holds; that card opens to it. */
  | { page: 'features'; item?: string; focus?: string }
  | {
      page: 'tasks';
      tab?: 'run' | 'sched' | 'done';
      /** Task id (`job:` / `task:` …) or schedule id. */
      sel?: string;
      create?: 'role' | 'code' | 'sched';
      focus?: string;
    };

export type PageId = NavTarget['page'];

export type Go = (target: NavTarget) => void;

/** The `common:nav` name of each page. */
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
  play: 'cardGame',
  onboarding: 'firstTimeSetup',
} as const;

/** A page's name in the display language; a route without one in `common:nav` keeps its own title. */
export function pageTitle(r: Pick<PageRoute, 'id' | 'title'>): string {
  const name = PAGE_NAME[r.id as keyof typeof PAGE_NAME] as (typeof PAGE_NAME)[keyof typeof PAGE_NAME] | undefined;
  return name ? i18next.t(`common:nav.${name}`) : r.title;
}

/** View flags a jump keeps, so a light-theme or still screenshot session stays in that mode. */
const CARRY = ['theme', 'still'];

let router: AnyRouter | null = null;

/** Called once by the app router; tests without a router fall back to the hash. */
export function setNavRouter(r: AnyRouter): void {
  router = r;
}

/** The plug-in rows left 设置 for 功能: a link to them lands there. */
function moved(t: NavTarget): NavTarget {
  if (t.page !== 'settings' || t.group !== 'perm') return t;
  return { page: 'features', ...(t.item ? { item: t.item } : {}), ...(t.focus ? { focus: t.focus } : {}) };
}

function landing(t: NavTarget): string | null {
  if (t.focus) return t.focus;
  if (t.page === 'features' && t.item) return `set-${t.item}`;
  if ((t.page === 'overview' || t.page === 'tasks') && t.sel) return `task-${t.sel}`;
  if (t.page === 'settings' && t.item) return `set-${t.item}`;
  if (t.page === 'diag' && t.item === 'usage') return 'diag-usage';
  if (t.page === 'diag' && t.item && t.item !== 'state') return `proc-${t.item}`;
  return null;
}

function currentQuery(): URLSearchParams {
  const hash = window.location.hash;
  const i = hash.indexOf('?');
  return new URLSearchParams(i < 0 ? '' : hash.slice(i + 1));
}

/** Hash route of a target, e.g. `/overview?sel=t1&focus=task-t1`, carrying `theme`/`still`; the desktop stack hands it to `openMain`. */
export function navRoute(target: NavTarget): string {
  const t = moved(target);
  const { page, focus: _focus, ...rest } = t;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(rest)) if (v != null) q.set(k, String(v));
  const land = landing(t);
  if (land) q.set('focus', land);
  const cur = currentQuery();
  for (const k of CARRY) {
    const v = cur.get(k);
    if (v != null && !q.has(k)) q.set(k, v);
  }
  return `/${page}?${q.toString()}`;
}

/** The one navigation function inside the main window. */
export const navigate: Go = (target) => {
  const route = navRoute(target);
  if (router) void router.history.push(route);
  else window.location.hash = `#${route}`;
};

export function useGo(): Go {
  return navigate;
}

/** How long the landing frame stays before it fades; `still` keeps it for screenshots. */
const HIGHLIGHT_MS = 1200;

/**
 * Landing highlight: after a jump, scroll the `[data-nav-target]` element into view and mark it with
 * `data-nav-hl` (yellow frame fading out). Targets that render later (async data) are awaited.
 */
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
