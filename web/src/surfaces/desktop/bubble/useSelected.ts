import { useEffect, useRef, useState } from 'react';

const WORDS = '[data-talk] [data-selectable]';

/** Whether words of hers are selected in the talk window. Once the press that selected them ends, `lend` gives the panel the
 *  keyboard, without which ⌘C or Ctrl+C goes to the app in front; copied or let go, `takeBack` returns it. */
export function useSelected(lend: () => void, takeBack: () => void): boolean {
  const [selected, setSelected] = useState(false);
  const keys = useRef({ lend, takeBack });
  keys.current = { lend, takeBack };
  useEffect(() => {
    const any = () => {
      const s = getSelection(), at = s?.anchorNode;
      return s != null && !s.isCollapsed && (at instanceof Element ? at : at?.parentElement)?.closest(WORDS) != null;
    };
    let lent = false;
    const back = () => {
      lent = false;
      keys.current.takeBack();
    };
    const changed = () => {
      setSelected(any());
      if (!lent || any()) return;
      // A card's field that has the keyboard now keeps it, and gives it back itself.
      if (document.activeElement instanceof HTMLTextAreaElement) lent = false;
      else back();
    };
    const released = () => {
      if (!any()) return;
      lent = true;
      keys.current.lend();
    };
    const copied = () => any() && back();
    // Another app has the keyboard: a selection left here would hold the window open.
    const left = () => {
      lent = false;
      if (any()) getSelection()!.removeAllRanges();
    };
    document.addEventListener('selectionchange', changed);
    document.addEventListener('pointerup', released);
    document.addEventListener('copy', copied);
    window.addEventListener('blur', left);
    return () => {
      document.removeEventListener('selectionchange', changed);
      document.removeEventListener('pointerup', released);
      document.removeEventListener('copy', copied);
      window.removeEventListener('blur', left);
    };
  }, []);
  return selected;
}
