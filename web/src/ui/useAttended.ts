import { useEffect, useState } from 'react';
import { MODAL_ROOT_ID } from './overlay';

/** Whether the window is shown and has focus: what only decorates moves only then. */
export function useAttended(): boolean {
  const read = () => !document.hidden && document.hasFocus();
  const [on, setOn] = useState(read);
  useEffect(() => {
    const sync = () => setOn(read());
    sync();
    window.addEventListener('focus', sync);
    window.addEventListener('blur', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  return on;
}

/** `useAttended`, and no dialog lies over the page: its blur is drawn again for whatever moves below it. */
export function useUncovered(): boolean {
  const attended = useAttended();
  const read = () => ![...(document.getElementById(MODAL_ROOT_ID)?.querySelectorAll('[aria-modal="true"]') ?? [])].some((el) => !el.closest('[data-closing]'));
  const [clear, setClear] = useState(read);
  useEffect(() => {
    const root = document.getElementById(MODAL_ROOT_ID);
    if (!root) return;
    const sync = () => setClear(read());
    sync();
    const seen = new MutationObserver(sync);
    seen.observe(root, { childList: true });
    return () => seen.disconnect();
  }, []);
  return attended && clear;
}
