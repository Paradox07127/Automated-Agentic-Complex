import { createContext, useContext, useLayoutEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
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
  /** Hides the shell's top bar while a page's view draws its own top edge over the whole window. */
  fullWindow?: (on: boolean) => void;
}

export const HeaderSlotContext = createContext<HeaderSlotValue | null>(null);

export interface PageHeaderSlotProps {
  /** Page tabs right after the title. */
  tabs?: ReactNode;
  /** Status readouts at the header's right end. */
  right?: ReactNode;
  /** The page's one primary button, at the far right. */
  action?: ReactNode;
  /** Bottom action bar content along the bottom of `<main>`. */
  bottom?: ReactNode;
}

function Portal({ node, into, inShell }: { node: ReactNode; into: HTMLElement | null; inShell: boolean }) {
  if (!node) return null;
  if (!inShell) return <>{node}</>;
  return into ? createPortal(node, into) : null;
}

/** Lets a page fill the shell's PageHeader and bottom action bar; outside the shell (unit tests) slots render in place. */
export function PageHeaderSlot({ tabs, right, action, bottom }: PageHeaderSlotProps) {
  const slot = useContext(HeaderSlotContext);
  return (
    <>
      <Portal node={tabs} into={slot?.tabs ?? null} inShell={!!slot} />
      <Portal node={right} into={slot?.right ?? null} inShell={!!slot} />
      <Portal node={action} into={slot?.action ?? null} inShell={!!slot} />
      <Portal node={bottom} into={slot?.bottom ?? null} inShell={!!slot} />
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


/** Mounted next to a view that draws its own top edge over the whole window: the shell hides its top bar until it unmounts. */
export function FullWindow() {
  const set = useContext(HeaderSlotContext)?.fullWindow;
  useLayoutEffect(() => {
    if (!set) return;
    set(true);
    return () => set(false);
  }, [set]);
  return null;
}
