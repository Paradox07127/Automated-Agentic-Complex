import { useCallback, useEffect, useRef, useState } from 'react';
import { getBridge, type CmdMode } from '../../bridge';
import { RingSlot } from './cmd/ring/RingSlot';
import { useAnchor } from './hooks/useAnchor';
import { useCommand } from './hooks/useCommand';
import { useContentSize } from './hooks/useContentSize';
import { useDeskPage } from './hooks/useDeskPage';
import { unvoiced, useDesktopState } from './hooks/useDesktopState';
import { useMountedLog } from './hooks/useMountedLog';
import { useRegions } from './hooks/useRegions';
import styles from './CmdRoot.module.css';

/** `stack.html#/cmd`: her wheel, opened and closed by native commands. */
export function CmdRoot() {
  useDeskPage();
  // The wheel draws nothing of the anchor; subscribing is how native learns the page is alive.
  useAnchor(() => null);
  const state = useDesktopState(unvoiced);
  const [mode, setMode] = useState<CmdMode | null>(null);
  const hide = useCallback(() => setMode(null), []);
  const command = useCommand(hide);
  useEffect(() => {
    if (command?.kind === 'open') setMode(command.mode);
  }, [command]);

  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useContentSize(rootRef);
  useMountedLog('cmd');

  // 快速输入 opens in the bubble (`#/bubble`), so an `input` open shows nothing here.
  return (
    <div ref={rootRef} className={styles.root} data-surface-root="cmd" data-mode={mode ?? undefined}>
      {mode === 'ring' && <RingSlot state={state} command={command} close={() => {
        hide();
        getBridge().window.close();
      }} />}
    </div>
  );
}
