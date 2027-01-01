import { useEffect, useState } from 'react';
import { getBridge, type DesktopCommand } from '../../../bridge';

/** The last command native sent this panel, without the wheel's `ringPointer`, which one batch with its `open` would put in its
 *  place. `hide` runs at its `close` and once the panel is no longer visible, which native also does without a command: a layer kept
 *  past that would show the panel again on its next resize. */
export function useCommand(hide: () => void): DesktopCommand | null {
  const [command, setCommand] = useState<DesktopCommand | null>(null);
  useEffect(() => getBridge().desktop.onCommand((c) => {
    if (c.kind !== 'ringPointer') setCommand(c);
  }), []);
  useEffect(() => {
    if (command?.kind === 'close') hide();
  }, [command, hide]);
  useEffect(() => getBridge().window.onVisibility((visible) => {
    if (!visible) hide();
  }), [hide]);
  return command;
}
