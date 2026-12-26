import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { useBlacklist } from '../../data/blacklist';
import { reread } from '../../data/queryClient';
import { pushDiagState, useDiagState } from '../../data/diag';
import { useRuntimePublic } from '../../data/runtime';
import { addFolder, MODELS_QUERY, SCOPES_QUERY } from './api';
import { diagView } from './diag';
import type { WireDiagSlice } from './wire';
import type { WireDiagState } from '../../domain/wire';
import { useAgentdConnection } from '../../data/runtimeSnapshot';
import { useNative } from '../../data/settings';
import { usePlugins } from '../../shell/plugins';

/** A grant is global. Only the picker still open on the same selection may attach it to a task. */
export function useAddFolder(enabled: boolean, selected?: string | null) {
  const client = useQueryClient();
  const choice = useRef(0);
  useLayoutEffect(() => () => { choice.current++; }, [enabled, selected]);
  return async (say: Parameters<typeof addFolder>[0]) => {
    if (!enabled) return null;
    const id = ++choice.current;
    const current = () => id === choice.current;
    const scope = await addFolder(say, current);
    if (scope) await reread(client, { queryKey: SCOPES_QUERY.queryKey });
    return current() ? scope : null;
  };
}

const once = { refetchOnWindowFocus: false } as const;
/** The blocks this page reads: a pushed state that changes none of them leaves the page undrawn (the selection is shared structurally). */
const slice = ({ gate, budget, hooks, connections, mouth_voice }: WireDiagState): WireDiagSlice => ({ gate, budget, hooks, connections, mouth_voice });
/** How often the model settings are read again while a browser sign-in is open, as the guide does. */
const PENDING_POLL_MS = 2000;

/** Every read the settings page makes. */
export function useSettingsData() {
  const bridge = getBridge();
  const qc = useQueryClient();
  const plugins = usePlugins();

  const native = useNative();
  const connection = useAgentdConnection();
  const runtime = useRuntimePublic();
  const models = useQuery({ ...MODELS_QUERY, enabled: plugins.light_ai, ...once,
    refetchInterval: (q) => (q.state.data?.chatgpt.pending ? PENDING_POLL_MS : false) });
  const diag = useDiagState({ ...once, select: slice });
  const blacklist = useBlacklist();
  const scopes = useQuery({ ...SCOPES_QUERY, enabled: plugins.personal_agent, ...once });
  useEffect(
    () =>
      bridge.diag.subscribe(
        (e) => {
          if (e.event === 'state' || e.event === 'blocks') pushDiagState(qc, e.event, e.data);
          else if (e.event === 'reset' || e.event === 'gap') void diag.refetch();
        },
        () => void diag.refetch(),
      ),
    [bridge, qc],
  );

  const view = useMemo(() => diagView(diag.data ?? null, diag.error), [diag.data, diag.error]);
  return { native, connection, runtime, models, diag, view, blacklist, scopes };
}
