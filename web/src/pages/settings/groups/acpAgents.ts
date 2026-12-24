import { useEffect, useState } from 'react';
import { failure, readAcpAgents, type AcpAgent } from '../api';

export function useAcpAgents(agentdOff: boolean, enabled: boolean) {
  const [list, setList] = useState<AcpAgent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const load = (probe = false, live = () => true) =>
    readAcpAgents(probe).then(
      (a) => {
        if (!live()) return;
        setList(a);
        setError(null);
      },
      (e) => {
        if (live()) setError(failure(e).text);
      },
    );
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    load(false, () => live);
    return () => {
      live = false;
    };
  }, [agentdOff, enabled]);
  const refresh = () => {
    setProbing(true);
    return load(true).finally(() => setProbing(false));
  };
  return { list, error, probing, refresh, reload: () => load() };
}

export type AcpState = ReturnType<typeof useAcpAgents>;
