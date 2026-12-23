import { createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { DecoLayerProps } from '../ui/game';
import { BottomBar, type BottomBarZones } from './BottomBar';

export interface HeaderSlotValue {
  /** The page header's tabs container, right after the title. */
  tabs?: HTMLElement | null;
  /** The page header's status container. */
  right: HTMLElement | null;
  /** The page header's primary-action container, right of the status. */
  action: HTMLElement | null;
  /** The bottom action bar container along the bottom of `<main>`. */
  bottom?: HTMLElement | null;
  /** The tone of the window's edge ornaments (EdgeDeco); null on a page that has none. */
  deco?: DecoLayerProps | null;
  /** Hides the shell's top bar while a page's view draws its own top edge over the whole window; `dark` also turns the edge ornaments white. */
  fullWindow?: (on: FullWindowDeco | null) => void;
}

export const HeaderSlotContext = createContext<HeaderSlotValue | null>(null);

/** The level above where the page is now, inside the page: the back key and Esc go there instead of to 主页. */
export interface UpLevel {
  /** Its name; the back key's tip says it. */
  label: string;
  go: () => void;
}

/** What the open page put on the top: the level above it and its title levels; the last one registered counts. */
export interface PageTop {
  /** `'none'`: the page has no level above it and 主页 is not one either: no back key, and Esc stays. */
  up: UpLevel | 'none' | null;
  title: readonly string[] | null;
}

const ups: (UpLevel | 'none')[] = [];
const titles: (readonly string[])[] = [];
let top: PageTop = { up: null, title: null };
const watchers = new Set<() => void>();

function publish() {
  top = { up: ups.at(-1) ?? null, title: titles.at(-1) ?? null };
  for (const w of watchers) w();
}

function enter<T>(list: T[], item: T) {
  list.push(item);
  publish();
  return () => {
    list.splice(list.indexOf(item), 1);
    publish();
  };
}

const watch = (w: () => void) => {
  watchers.add(w);
  return () => void watchers.delete(w);
};

/** The open page's up level and title levels, for the shell's top. */
export function usePageTop(): PageTop {
  return useSyncExternalStore(watch, () => top);
}

export interface PageHeaderSlotProps {
  /** Page tabs right after the title. */
  tabs?: ReactNode;
  /** Status readouts at the header's right end. */
  right?: ReactNode;
  /** The page's one primary button, at the far right. */
  action?: ReactNode;
  /** The level the back key and Esc go up to; without one they go to 主页, and `'none'` leaves the page without either. */
  up?: UpLevel | 'none';
  /** The title's levels, first to last, in place of the page's name. */
  title?: readonly string[];
}

function Portal({ node, into, inShell }: { node: ReactNode; into: HTMLElement | null; inShell: boolean }) {
  if (!node) return null;
  if (!inShell) return <>{node}</>;
  return into ? createPortal(node, into) : null;
}

/** Lets a page fill the shell's PageHeader; outside the shell (unit tests) slots render in place. */
export function PageHeaderSlot({ tabs, right, action, up, title }: PageHeaderSlotProps) {
  const slot = useContext(HeaderSlotContext);
  const inShell = !!slot;
  // A page passes a new closure on each render: the entry keeps its name and calls the latest one.
  const level = up === 'none' ? undefined : up;
  const go = useRef(level?.go);
  go.current = level?.go;
  const upLabel = level?.label, none = up === 'none';
  useLayoutEffect(() => {
    if (!inShell || (upLabel == null && !none)) return;
    return enter(ups, upLabel == null ? 'none' : { label: upLabel, go: () => go.current?.() });
  }, [inShell, upLabel, none]);
  const titleKey = title ? JSON.stringify(title) : null;
  useLayoutEffect(() => {
    if (!inShell || titleKey == null) return;
    return enter(titles, JSON.parse(titleKey) as string[]);
  }, [inShell, titleKey]);
  return (
    <>
      <Portal node={tabs} into={slot?.tabs ?? null} inShell={inShell} />
      <Portal node={right} into={slot?.right ?? null} inShell={inShell} />
      <Portal node={action} into={slot?.action ?? null} inShell={inShell} />
    </>
  );
}

/** Lets a page fill the shell's 44px dark bottom action bar along the bottom of `<main>`: its key hints or filters, its page-level actions. */
export function BottomBarSlot({ lead, actions }: BottomBarZones) {
  const slot = useContext(HeaderSlotContext);
  return <Portal node={<BottomBar lead={lead} actions={actions} />} into={slot?.bottom ?? null} inShell={!!slot} />;
}


/** The edge ornaments under a full-window view: white on its own dark ground, or the page's tone when the page's ground stays. */
export type FullWindowDeco = 'dark' | 'page';

/** Mounted next to a view that draws its own top edge over the whole window: the shell hides its top bar until it unmounts. */
export function FullWindow({ deco = 'dark' }: { deco?: FullWindowDeco }) {
  const set = useContext(HeaderSlotContext)?.fullWindow;
  useLayoutEffect(() => {
    if (!set) return;
    set(deco);
    return () => set(null);
  }, [set, deco]);
  return null;
}
