import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useAway, usePopupLayer } from './popup';

interface ListboxOptions {
  count: number;
  selected: number;
  disabled: boolean | undefined;
  /** The list's place beside the control's box; one function for the control's whole life. */
  place: (box: DOMRect, list: HTMLElement) => CSSProperties;
  /** Picks a row; false keeps the list open. */
  choose: (i: number) => boolean;
}

/** The list a control opens over the page (Select, Stepper): the row in focus, the keys, and what opens and closes it. */
export function useListbox({ count, selected, disabled, place, choose }: ListboxOptions) {
  const [open, setOpen] = useState(false);
  if (open && disabled) setOpen(false);
  const [active, setActive] = useState(selected);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const placeList = useCallback(() => (root.current && list.current ? place(root.current.getBoundingClientRect(), list.current) : null), [place]);
  const layer = usePopupLayer(open, root, placeList);
  useAway(open, () => setOpen(false), [root, list]);

  useEffect(() => {
    if (open) list.current?.focus();
  }, [open]);
  useEffect(() => {
    // Only once placed: before that the list sits at the page's foot, and revealing it would scroll the page.
    if (layer) list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [layer !== undefined, active]);

  const show = () => {
    setActive(selected);
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const pick = (i: number) => {
    if (choose(i)) close();
  };
  const onTriggerKey = (e: KeyboardEvent) => {
    if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    show();
  };
  const onListKey = (e: KeyboardEvent) => {
    const move: Record<string, number> = { ArrowDown: Math.min(count - 1, active + 1), ArrowUp: Math.max(0, active - 1), Home: 0, End: count - 1 };
    if (e.key in move) {
      e.preventDefault();
      setActive(move[e.key]!);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pick(active);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') {
      // The list sits at the end of body: Tab goes on from the trigger, Shift+Tab lands on it.
      trigger.current?.focus();
      if (e.shiftKey) e.preventDefault();
      setOpen(false);
    }
  };

  return {
    open,
    root,
    list,
    layer,
    trigger: { ref: trigger, 'aria-haspopup': 'listbox', 'aria-expanded': open, 'aria-controls': open ? `${id}-list` : undefined, disabled, onClick: () => (open ? setOpen(false) : show()), onKeyDown: onTriggerKey },
    box: { ref: list, id: `${id}-list`, role: 'listbox', 'data-overlay': '', style: layer?.place, tabIndex: -1, 'aria-activedescendant': `${id}-o${active}`, onKeyDown: onListKey },
    row: (i: number) => ({ id: `${id}-o${i}`, role: 'option', 'data-active': i === active || undefined, onMouseEnter: () => setActive(i), onClick: () => pick(i) }),
  } as const;
}
