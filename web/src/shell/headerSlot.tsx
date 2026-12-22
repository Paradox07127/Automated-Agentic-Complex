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
  up: UpLevel | null;
  title: readonly string[] | null;
}

const ups: UpLevel[] = [];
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
  /** Bottom action bar content along the bottom of `<main>`. */
  bottom?: ReactNode;
  /** The level the back key and Esc go up to; without one they go to 主页. */
  up?: UpLevel;
  /** The title's levels, first to last, in place of the page's name. */
  title?: readonly string[];
}

function Portal({ node, into, inShell }: { node: ReactNode; into: HTMLElement | null; inShell: boolean }) {
  if (!node) return null;
  if (!inShell) return <>{node}</>;
  return into ? createPortal(node, into) : null;
}

/** Lets a page fill the shell's PageHeader and bottom action bar; outside the shell (unit tests) slots render in place. */
export function PageHeaderSlot({ tabs, right, action, bottom, up, title }: PageHeaderSlotProps) {
  const slot = useContext(HeaderSlotContext);
  const inShell = !!slot;
  // A page passes a new closure on each render: the entry keeps its name and calls the latest one.
  const go = useRef(up?.go);
  go.current = up?.go;
  const upLabel = up?.label;
  useLayoutEffect(() => {
    if (!inShell || upLabel == null) return;
    return enter(ups, { label: upLabel, go: () => go.current?.() });
  }, [inShell, upLabel]);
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
      <Portal node={bottom} into={slot?.bottom ?? null} inShell={inShell} />
    </>
  );
}

export interface BottomBarSlotProps extends BottomBarZones {
  /** Free layout, when the page draws the bar's content itself; the zones take its place when given. */
  children?: ReactNode;
}

/** Lets a page fill the shell's 44px dark bottom action bar along the bottom of `<main>`: its key hints or filters, a status line, its page-level actions. */
export function BottomBarSlot({ children, lead, status, actions }: BottomBarSlotProps) {
  const slot = useContext(HeaderSlotContext);
  const zoned = lead != null || status != null || actions != null;
  return <Portal node={zoned ? <BottomBar lead={lead} status={status} actions={actions} /> : children} into={slot?.bottom ?? null} inShell={!!slot} />;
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
