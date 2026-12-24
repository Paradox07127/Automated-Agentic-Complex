import { useEffect, useState } from 'react';
import { useRuntimePublic } from '../../data/runtime';
import type { WireRuntimePublic } from '../../domain/wire';
import type { PluginFlipRequest } from '../../shell/CmdPalette.data';
import { navigate } from '../../shell/nav';
import { useNative } from '../../data/settings';
import { pluginFlip } from './flip';
import { useSettingsModel } from './model';
import { askMerged } from './readings';
import type { Native } from './native';
import { SettingsOverlays } from './SettingsOverlays';

/** ⌘K's plug-in switch, by the rules of its card on 功能, or `text`, the question an update leaves about what she reads. Stays mounted after either: its asks and its 撤销 need the model. */
export function FlipHost({ request }: { request: PluginFlipRequest | 'text' }) {
  const native = useNative();
  const runtime = useRuntimePublic();
  // The model starts from the values saved now, not from a page's earlier read of them.
  const [read, setRead] = useState(false);
  if (!read && native.data && !native.isFetching && !runtime.isLoading) setRead(true);
  return read && <Flip request={request} native={native.data!} runtime={runtime.data ?? null} />;
}

function Flip({ request, native, runtime }: { request: PluginFlipRequest | 'text'; native: Native; runtime: WireRuntimePublic | null }) {
  const model = useSettingsModel({ native, runtime, everyUndo: true });
  useEffect(() => {
    void (request === 'text' ? askMerged(model) : pluginFlip({ model, goRow: (item) => navigate({ page: 'features', item }) })(request.id, request.on, request.with));
    // Once for each press in ⌘K.
  }, [request]);
  return <SettingsOverlays model={model} />;
}
