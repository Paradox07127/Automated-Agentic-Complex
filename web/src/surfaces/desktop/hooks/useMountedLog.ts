import { useEffect } from 'react';

/** One info line, `mounted <surface> <route>`, in the shell's ui.log; nothing outside the shell. */
export function useMountedLog(surface: 'cmd' | 'bubble' | 'chip' | 'console' | 'dock') {
  useEffect(() => {
    window.agenticComplex?.window.logInfo(`mounted ${surface} ${window.location.hash || '#/'}`);
  }, [surface]);
}
