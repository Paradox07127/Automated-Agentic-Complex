import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useRuntimePublic } from '../../data/runtime';
import type { WireRuntimePublic } from '../../domain/wire';
import type { PluginFlipRequest } from '../../shell/CmdPalette.data';
import { navigate } from '../../shell/nav';
import { useCharSettings } from '../character/settings';
import { runtimeView } from './ctx';
import { pluginFlip } from './flip';
import { useSettingsModel } from './model';
import type { Native } from './native';
import { SettingsOverlays } from './SettingsOverlays';

/** ⌘K's plug-in switch, by the rules of its card on 功能. Stays mounted after a flip: its asks and its 撤销 need the model. */
export function FlipHost({ request }: { request: PluginFlipRequest }) {
  const native = useCharSettings().q;
  const runtime = useRuntimePublic();
  // The model starts from the values saved now, not from a page's earlier read of them.
  const [read, setRead] = useState(false);
  if (!read && native.data && !native.isFetching && !runtime.isLoading) setRead(true);
  return read && <Flip request={request} native={native.data!} runtime={runtime.data ?? null} />;
}

function Flip({ request, native, runtime }: { request: PluginFlipRequest; native: Native; runtime: WireRuntimePublic | null }) {
  const model = useSettingsModel({}, { native, runtime, everyUndo: true });
  const client = useQueryClient();
  useEffect(() => {
    void pluginFlip({ model, runtime: runtime && runtimeView(runtime), goRow: (item) => navigate({ page: 'features', item }), client })(request.id, request.on, request.with);
    // Once for each press in ⌘K.
  }, [request]);
  return <SettingsOverlays model={model} />;
}
