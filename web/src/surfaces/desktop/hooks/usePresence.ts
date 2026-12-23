import { useEffect, useState } from 'react';
import { getBridge } from '../../../bridge';
import { type DesktopPresence, nextPresence } from '../tags/presence';

/** agentd's `/desktop/presence` as native forwards it, `offline` while native cannot reach agentd; null before the first push. */
export function usePresence(): DesktopPresence | null {
  const [presence, setPresence] = useState<DesktopPresence | null>(null);
  useEffect(() => getBridge().desktop.onPresence((pushed) => setPresence((last) => nextPresence(last, pushed as DesktopPresence))), []);
  return presence;
}
