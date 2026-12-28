import { QueryClientProvider } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CONSOLE_LIFT } from '../../../../protocol/ui-bridge/desktop.mts';
import { getBridge } from '../../bridge';
import { createQueryClient } from '../../data/queryClient';
import { ConsoleSlot } from './cmd/console/ConsoleSlot';
import { useAnchor } from './hooks/useAnchor';
import { useCommand } from './hooks/useCommand';
import { useContentSize } from './hooks/useContentSize';
import { useDeskPage } from './hooks/useDeskPage';
import { unvoiced, useDesktopState } from './hooks/useDesktopState';
import { useMountedLog } from './hooks/useMountedLog';
import { usePresence } from './hooks/usePresence';
import { useRegions } from './hooks/useRegions';
import styles from './CmdRoot.module.css';

/** The console's larger gap from the menu bar or taskbar, and as much at the far edge. */
const CLEAR = 2 * CONSOLE_LIFT;

/** `stack.html#/console`: 控制台 under the menu bar item, in its own panel, opened and closed by its own native commands. */
export function ConsoleRoot() {
  useDeskPage();
  // The native host waits for this subscription even while the menu is closed.
  const room = useAnchor((a) => Math.floor(a?.room.height ?? 0));
  const state = useDesktopState(unvoiced);
  const presence = usePresence();
  const [open, setOpen] = useState<number | null>(null);
  const [queryClient] = useState(createQueryClient);
  const hide = useCallback(() => setOpen(null), []);
  const command = useCommand(hide);
  useEffect(() => {
    if (command?.kind === 'openConsole') setOpen(command.id);
  }, [command]);
  const close = useCallback(() => {
    if (open === null) return;
    setOpen(current => current === open ? null : current);
    getBridge().window.close(open);
  }, [open]);
  useLayoutEffect(() => {
    if (open === null) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      close();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [open, close]);

  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useContentSize(rootRef);
  useMountedLog('console');

  return (
    <div ref={rootRef} className={styles.root} data-surface-root="console">
      {open !== null && (
        <QueryClientProvider client={queryClient}>
          <ConsoleSlot key={open} state={state} presence={presence} close={close} maxHeight={room > CLEAR ? room - CLEAR : undefined} />
        </QueryClientProvider>
      )}
    </div>
  );
}
