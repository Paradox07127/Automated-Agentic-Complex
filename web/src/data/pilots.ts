import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { driveBot, readPilots, takeBack } from '../bridge/agentd';
import type { PilotsResponse } from '../bridge/agentd-routes.generated';
import { usePlugins } from '../shell/plugins';

/** What drives her can change without the page: a bot that is stopped lets go of her. */
const POLL_MS = 2000;
const KEY = ['pilots'];

/** Who drives her and who may. Read while `on` and 外部智能体接入 is on. */
export function usePilots(on = true) {
  const qc = useQueryClient();
  const enabled = usePlugins().external_access && on;
  const query = useQuery({ queryKey: KEY, queryFn: readPilots, enabled, refetchInterval: POLL_MS });
  const put = (now: PilotsResponse) => qc.setQueryData(KEY, now);
  const back = useMutation({ mutationFn: takeBack, onSuccess: put });
  const drive = useMutation({ mutationFn: driveBot, onSettled: () => qc.invalidateQueries({ queryKey: KEY }) });
  return { pilots: enabled ? query.data : undefined, error: query.error, put, back, drive };
}
