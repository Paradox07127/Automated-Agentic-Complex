import { useEffect, useRef, useState } from 'react';
import { getBridge, type CmdMode } from '../../bridge';
import { RingSlot } from './cmd/ring/RingSlot';
import { useAnchor } from './hooks/useAnchor';
import { useCommand } from './hooks/useCommand';
import { useContentSize } from './hooks/useContentSize';
import { useDeskPage } from './hooks/useDeskPage';
import { unvoiced, useDesktopState } from './hooks/useDesktopState';
import { useMountedLog } from './hooks/useMountedLog';
import { usePresence } from './hooks/usePresence';
import { useRegions } from './hooks/useRegions';
import styles from './CmdRoot.module.css';

/** `stack.html#/cmd`: her wheel, opened and closed by native commands; 控制台 has its own panel. */
export function CmdRoot() {
  useDeskPage();

  // The wheel draws nothing of the anchor; subscribing is how native learns the page is alive.
  useAnchor(() => null);
  const state = useDesktopState(unvoiced);
  const presence = usePresence();
  const command = useCommand();
  const [mode, setMode] = useState<CmdMode | null>(null);
  useEffect(() => {
    if (command?.kind === 'open') setMode(command.mode);
    else if (command?.kind === 'close') setMode(null);
  }, [command]);
  // A native dismissal (outside click or panel reload) also clears the local layer.
  useEffect(
    () =>
      getBridge().window.onVisibility((visible) => {
        if (!visible) setMode(null);
      }),
    [],
  );

  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useContentSize(rootRef);
  useMountedLog('cmd');

  // 快速输入 opens in the bubble (`#/bubble`), so an `input` open shows nothing here.
  return (
    <div ref={rootRef} className={styles.root} data-surface-root="cmd" data-mode={mode ?? undefined}>
      {mode === 'ring' && <RingSlot state={state} presence={presence} command={command} close={() => {
        setMode(null);
        getBridge().window.close();
      }} />}
    </div>
  );
}
