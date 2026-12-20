import { useEffect } from 'react';

/** Writes one info line to the shell's ui.log through `window.logInfo`; nothing outside the shell. */
export function logInfo(message: string) {
  window.agenticComplex?.window.logInfo(message);
}

/** `mounted <surface> <route>` once the desktop entry has mounted. */
export function useMountedLog(surface: 'cmd' | 'bubble' | 'chip' | 'console' | 'dock') {
  useEffect(() => {
    logInfo(`mounted ${surface} ${window.location.hash || '#/'}`);
  }, [surface]);
}
