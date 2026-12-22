// The fake bridge's `services.*`: config.json's `services` at the shell's defaults, mocap on 应用内置, every other one off. It takes any record (the
// shell checks it), runs nothing, and reads a supervised service as running.
import type { RuntimeSnapshot } from '../protocol';
import type { ServicesOps } from '../services';
import type { ServiceId, ServiceRecord } from '../../../../protocol/ui-bridge/shell.mts';

const DEFAULTS: Record<ServiceId, ServiceRecord> = {
  tts: { mode: 'off', url: 'http://127.0.0.1:9888', ssh_host: '', start_script: '', command: [], cwd: '' },
  tts_api: { mode: 'off', url: 'http://127.0.0.1:9880', ssh_host: '', start_script: '', command: [], cwd: '' },
  tts_openai: { mode: 'off', url: 'http://127.0.0.1:8880', ssh_host: '', start_script: '', command: [], cwd: '' },
  tts_breeze: { mode: 'off', url: 'http://127.0.0.1:8090', ssh_host: '', start_script: '', command: [], cwd: '' },
  motion: { mode: 'off', url: 'http://127.0.0.1:48830', ssh_host: '', start_script: '', command: [], cwd: '' },
  mocap: { mode: 'app', url: 'http://127.0.0.1:48840', ssh_host: '', start_script: '', command: [], cwd: '' },
  llm: { mode: 'off', url: 'http://127.0.0.1:11434/v1', ssh_host: '', start_script: '', command: [], cwd: '' },
};

const TTS_IDS: ReadonlySet<ServiceId> = new Set(['tts', 'tts_api', 'tts_openai', 'tts_breeze']);
const origin = (url: string) => URL.parse(url)?.origin ?? url;

const copy = (r: Record<ServiceId, ServiceRecord>) =>
  Object.fromEntries(Object.entries(r).map(([id, x]) => [id, { ...x, command: [...x.command] }])) as Record<ServiceId, ServiceRecord>;

/** `demo=voice-api` / `voice-api-empty`, `voice-openai`, `voice-sync`, `voice-breeze-api`: that voice interface's service on 地址; `demo=motion` /
 *  `motion-empty` / `motion-generated`: the motion model's. */
const DEMO_ON: Readonly<Record<string, ServiceId>> = { 'voice-api': 'tts_api', 'voice-api-empty': 'tts_api', 'voice-openai': 'tts_openai', 'voice-sync': 'tts', 'voice-breeze-api': 'tts_breeze',
  motion: 'motion', 'motion-empty': 'motion', 'motion-generated': 'motion' };

export function fakeServices(demo: string | null = null): { ops: ServicesOps; runtime: () => RuntimeSnapshot['services'] } {
  const records = copy(DEFAULTS);
  const on = DEMO_ON[demo ?? ''];
  if (on) records[on].mode = 'url';
  const supervised = (id: ServiceId) => records[id].mode === 'ssh' || records[id].mode === 'local';
  const act = async (id: ServiceId) => (supervised(id) ? { ok: true as const, line: null } : { ok: false as const, error: 'not_supervised' as const, line: null });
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
