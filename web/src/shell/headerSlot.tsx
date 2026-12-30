import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import type { DecoLayerProps } from '../ui/game';
import styles from './BottomBar.module.css';

export interface HeaderSlotValue {
  tabs?: HTMLElement | null;
  right: HTMLElement | null;
  action: HTMLElement | null;
  bottom?: HTMLElement | null;
  /** Above the page: what it says of its reads (features/fix PageReads). */
  bars?: HTMLElement | null;
  /** The tone of the window's edge ornaments (EdgeDeco); null on a page that has none. */
  deco?: DecoLayerProps | null;
  /** Hides the shell's top bar while a page's view draws its own top edge over the whole window; `dark` also turns the edge ornaments white. */
  fullWindow?: (on: FullWindowDeco | null) => void;
}

export const HeaderSlotContext = createContext<HeaderSlotValue | null>(null);

/** The level above where the page is now, inside the page: the back key and Esc go there instead of to 主页. */
interface UpLevel {
  /** Its name; the back key's tip says it. */
  label: string;
  go: () => void;
}

/** What the open page put on the top; the last one registered counts. */
export interface PageTop {
  /** `'none'`: the page has no level above it and 主页 is not one either: no back key, and Esc stays. */
  up: UpLevel | 'none' | null;
  title: readonly string[] | null;
  /** The ground under the top follows the theme. */
  themed: boolean;
}

const ups: (UpLevel | 'none')[] = [];
const titles: (readonly string[])[] = [];
const themeds: true[] = [];
export const usePageTop = create<PageTop>(() => ({ up: null, title: null, themed: false }));
const publish = () => usePageTop.setState({ up: ups.at(-1) ?? null, title: titles.at(-1) ?? null, themed: themeds.length > 0 });

function enter<T>(list: T[], item: T) {
  list.push(item);
  publish();
  return () => {
    list.splice(list.indexOf(item), 1);
    publish();
  };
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
  /** The page's ground under 角色's top follows the theme; without it that top is light in either. */
  themed?: boolean;
}

/** Outside the shell (unit tests) a slot renders in place. */
export function Slot({ name, children }: { name: 'tabs' | 'right' | 'action' | 'bottom' | 'bars'; children: ReactNode }) {
  const slot = useContext(HeaderSlotContext);
  if (!children) return null;
  if (!slot) return children;
  const into = slot[name];
  return into ? createPortal(children, into) : null;
}

/** Lets a page fill the shell's PageHeader. */
export function PageHeaderSlot({ tabs, right, action, up, title, themed }: PageHeaderSlotProps) {
  const inShell = useContext(HeaderSlotContext) !== null;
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
  useLayoutEffect(() => (inShell && themed ? enter(themeds, true) : undefined), [inShell, themed]);
  return (
    <>
      <Slot name="tabs">{tabs}</Slot>
      <Slot name="right">{right}</Slot>
      <Slot name="action">{action}</Slot>
    </>
  );
}

/** Lets a page fill the shell's 44px dark bottom action bar along the bottom of `<main>`: `lead` its key hints or filters at the left, `actions` its
 *  page-level actions at the right, the main one last. */
export function BottomBarSlot({ lead, actions }: { lead?: ReactNode; actions?: ReactNode }) {
  return (
    <Slot name="bottom">
      <div className={styles.bar}>
        {lead != null && <div className={styles.lead}>{lead}</div>}
        {actions != null && <div className={styles.actions}>{actions}</div>}
      </div>
    </Slot>
  );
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
