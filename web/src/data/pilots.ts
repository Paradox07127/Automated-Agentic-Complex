import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { driveBot, readPilots, takeBack } from '../bridge/agentd';
import type { PilotsResponse } from '../bridge/agentd-routes.generated';
import { usePlugins } from '../shell/plugins';
import { useKeptError } from './keptError';
import { useRuntimeSnapshot } from './runtimeSnapshot';

/** What drives her can change without the page: a bot that is stopped lets go of her. */
const POLL_MS = 2000;
const KEY = ['pilots'];

/** Who drives her and who may. Read while `on` and 外部智能体接入 is on. `hidden`: nobody can drive her, so a page reads the bots once, to edit them. */
export function usePilots(on = true) {
  const qc = useQueryClient();
  const enabled = usePlugins().external_access && on;
  const hidden = useRuntimeSnapshot()?.visibility.hidden === true;
  const query = useKeptError(useQuery({
    queryKey: KEY, queryFn: readPilots, enabled, refetchInterval: hidden ? false : POLL_MS, refetchOnWindowFocus: !hidden,
  }));
  const put = async (now: PilotsResponse) => {
    // A read on its way holds the list from before `now`.
    await qc.cancelQueries({ queryKey: KEY });
    qc.setQueryData(KEY, now);
  };
  const back = useMutation({ mutationFn: takeBack, onSuccess: put });
  const drive = useMutation({ mutationFn: driveBot, onSettled: () => qc.invalidateQueries({ queryKey: KEY }) });
  const pilots = hidden && query.data ? { ...query.data, driving: null } : query.data;
  return { pilots: enabled ? pilots : undefined, hidden, error: query.error, put, back, drive };
}
