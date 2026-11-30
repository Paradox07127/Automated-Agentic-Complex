import { useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import { getBridge } from '../../bridge';
import { useBlacklist } from '../../data/blacklist';
import { DIAG_STATE_KEY, pushDiagState, useDiagState } from '../../data/diag';
import { useRuntimePublic } from '../../data/runtime';
import { readModels, readScopes } from './api';
import { demoDiag } from './demoInit';
import { diagView } from './diag';
import { loadNative, type SchemaRow } from './native';
import type { WireModelSettings } from './wire';
import { useAgentdConnection } from '../../data/agentdConnection';
import { usePlugins } from '../../shell/plugins';

const once = { refetchOnWindowFocus: false } as const;

/**
 * Every read the settings page makes: the native config through the bridge, the rest from agentd. `/diag/state` is
 * kept current by the diag stream's `state` events (the feed carries no observation events). `demo` reaches only the
 * fake bridge's mocks.
 */
export function useSettingsData(demo: string | null) {
  const bridge = getBridge();
  const qc = useQueryClient();
  const fake = !window.agenticComplex;
  const plugins = usePlugins();

  const native = useQuery({ queryKey: ['settings', 'native', demo], queryFn: () => loadNative(bridge), ...once });
  const schema = useQuery({
    queryKey: ['settings', 'schema'],
    queryFn: async () => Object.fromEntries(((await bridge.settings.schema()) as SchemaRow[]).map((r) => [r.id, r])),
    ...once,
  });
  const connection = useAgentdConnection();
  const runtime = useRuntimePublic({ demo });
  const models = useQuery({ queryKey: ['settings', 'models'], queryFn: () => (fake && demo ? get<WireModelSettings>(`/model/settings?demo=${demo}`) : readModels()), enabled: plugins.light_ai, ...once });
  const diag = useDiagState(once);
  const blacklist = useBlacklist(once);
  const scopes = useQuery({ queryKey: ['settings', 'scopes'], queryFn: async () => (await readScopes()).scopes, enabled: plugins.personal_agent, ...once });
  useEffect(
    () =>
      bridge.diag.subscribe(
        (e) => {
          if (e.event !== 'state') return;
          try {
            // A GET still out read an older state; cancelled, it does not land over this one.
            void qc.cancelQueries({ queryKey: DIAG_STATE_KEY, exact: true });
            pushDiagState(qc, e.data);
          } catch {
            void diag.refetch();
          }
        },
        () => void diag.refetch(),
      ),
    [bridge, qc],
  );

  // A menu changed config.json (e.g. 自由活动): read the native values again.
  useEffect(() => bridge.settings.onChange(() => void qc.invalidateQueries({ queryKey: ['settings', 'native'] })), [bridge, qc]);

  const view = useMemo(() => diagView(fake ? demoDiag(demo, diag.data ?? null) : (diag.data ?? null)), [diag.data, fake, demo]);
  return { native, schema, connection, runtime, models, diag, view, blacklist, scopes };
}
