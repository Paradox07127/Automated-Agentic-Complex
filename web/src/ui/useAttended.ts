import { useEffect, useState } from 'react';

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
