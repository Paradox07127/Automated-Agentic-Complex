// The fake bridge's `services.*`: config.json's `services` at the shell's defaults, motion and mocap on 应用内置, every other one off. It takes any record (the
// shell checks it), runs nothing, and reads a supervised service as running.
import type { RuntimeSnapshot } from '../protocol';
import type { ServicesOps } from '../services';
import { SERVICES } from '../../../../protocol/settings/settings.generated.mts';
import type { ServiceId, ServiceRecord } from '../../../../protocol/ui-bridge/shell.mts';

const DEFAULTS = Object.fromEntries(SERVICES.map(({ id, mode, url }) => [id, { mode, url, command: [], cwd: '' }])) as unknown as Record<ServiceId, ServiceRecord>;

const TTS_IDS: ReadonlySet<ServiceId> = new Set(['tts_api', 'tts_openai', 'tts_breeze']);
const origin = (url: string) => URL.parse(url)?.origin ?? url;

const copy = (r: Record<ServiceId, ServiceRecord>) =>
  Object.fromEntries(Object.entries(r).map(([id, x]) => [id, { ...x, command: [...x.command] }])) as Record<ServiceId, ServiceRecord>;

export function fakeServices(): { ops: ServicesOps; runtime: () => RuntimeSnapshot['services'] } {
  const records = copy(DEFAULTS);
  const supervised = (id: ServiceId) => records[id].mode === 'local';
  const act = async (id: ServiceId) => (supervised(id) ? { ok: true as const } : { ok: false as const, error: 'not_supervised' as const });
  return {
    ops: {
      read: async () => copy(records),
      save: async (id, record) => {
        const old = records[id];
        // As native: any voice service's token stays only while its scheme, host and port do.
        const cleared = TTS_IDS.has(id) && old.mode !== 'off' && (record.mode === 'off' || origin(old.url) !== origin(record.url));
        records[id] = { ...record, command: [...record.command] };
        return { ok: true, ...(cleared && { ttsTokenCleared: true as const }) };
      },
      start: act,
      stop: act,
      restart: act,
    },
    runtime: () => Object.fromEntries((Object.keys(records) as ServiceId[]).map((id) =>
      [id, { mode: records[id].mode, state: supervised(id) ? { kind: 'running' as const } : null, pid: null, detail: null, reachable: records[id].mode === 'url' ? true : null }])) as RuntimeSnapshot['services'],
  };
}
