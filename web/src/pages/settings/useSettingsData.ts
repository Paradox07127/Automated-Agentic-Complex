import { useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import { getBridge } from '../../bridge';
import { useBlacklist } from '../../data/blacklist';
import { pushDiagState, useDiagState } from '../../data/diag';
import { useRuntimePublic } from '../../data/runtime';
import { CHAR_SETTINGS_KEY } from '../../features/character/usePreview';
import { readModels, readScopes } from './api';
import { demoDiag } from './demoInit';
import { diagView } from './diag';
import { loadNative } from './native';
import type { WireDiagSlice, WireModelSettings } from './wire';
import type { WireDiagState } from '../../domain/wire';
import { useAgentdConnection } from '../../data/agentdConnection';
import { usePlugins } from '../../shell/plugins';

const once = { refetchOnWindowFocus: false } as const;
/** The blocks this page reads: a pushed state that changes none of them leaves the page undrawn (the selection is shared structurally). */
const slice = ({ gate, budget, hooks, connections, mouth_voice }: WireDiagState): WireDiagSlice => ({ gate, budget, hooks, connections, mouth_voice });
/** How often the model settings are read again while a browser sign-in is open, as the guide does. */
const PENDING_POLL_MS = 2000;

/** Every read the settings page makes; `demo` reaches only the fake bridge. */
export function useSettingsData(demo: string | null) {
  const bridge = getBridge();
  const qc = useQueryClient();
  const fake = import.meta.env.MODE !== 'app' && !window.agenticComplex;
  const plugins = usePlugins();

  const native = useQuery({ queryKey: CHAR_SETTINGS_KEY, queryFn: () => loadNative(bridge), ...once });
  const schema = useQuery({
    queryKey: ['settings', 'schema'],
    queryFn: async () => Object.fromEntries((await bridge.settings.schema()).map((r) => [r.id, r])),
    ...once,
  });
  const connection = useAgentdConnection();
  const runtime = useRuntimePublic({ demo });
  const models = useQuery({ queryKey: ['settings', 'models'], queryFn: () => (fake && demo ? get<WireModelSettings>(`/model/settings?demo=${demo}`) : readModels()), enabled: plugins.light_ai, ...once,
    refetchInterval: (q) => (q.state.data?.chatgpt.pending ? PENDING_POLL_MS : false) });
  const diag = useDiagState({ ...once, select: slice });
  const blacklist = useBlacklist(once);
  const scopes = useQuery({ queryKey: ['settings', 'scopes'], queryFn: async () => (await readScopes()).scopes, enabled: plugins.personal_agent, ...once });
  useEffect(
    () =>
      bridge.diag.subscribe(
        (e) => {
          if (e.event === 'state') pushDiagState(qc, e.data);
        },
        () => void diag.refetch(),
      ),
    [bridge, qc],
  );

  useEffect(() => bridge.settings.onChange(() => void qc.invalidateQueries({ queryKey: CHAR_SETTINGS_KEY })), [bridge, qc]);

  const view = useMemo(() => diagView(fake ? demoDiag(demo, diag.data ?? null) : (diag.data ?? null), diag.error), [diag.data, diag.error, fake, demo]);
  return { native, schema, connection, runtime, models, diag, view, blacklist, scopes };
}
