import { useEffect, useState } from 'react';
import { getBridge } from '../bridge';
import { toast } from './toast';

const WAIT_MS = 30_000;

/** A page's restart of agentd: whether it runs, and what starts it. The shell's call returns at once; the restart is done
 *  when the page's own reads find agentd connected again. */
export function useAgentdRestart(offline: boolean, words: { asked: string; back: string; late: string; failed: (e: unknown) => string }) {
  const [restarting, setRestarting] = useState(false);
  useEffect(() => {
    if (!restarting) return;
    if (!offline) {
      setRestarting(false);
      toast(words.back);
      return;
    }
    const id = setTimeout(() => {
      setRestarting(false);
      toast(words.late, { severity: 'danger' });
    }, WAIT_MS);
    return () => clearTimeout(id);
  }, [restarting, offline]);
  const restart = () => {
    if (restarting) return;
    setRestarting(true);
    getBridge().supervisor.restart('agentd').then(
      () => toast(words.asked),
      (e: unknown) => {
        setRestarting(false);
        toast(words.failed(e), { severity: 'danger' });
      },
    );
  };
  return [restarting, restart] as const;
}
