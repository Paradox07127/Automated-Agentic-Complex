// The 服务 cards' edits as drafts of the page: each service's fields as typed, saved whole by the bottom bar's 应用.
import { SERVICE_IDS, type ServiceId, type ServiceRecord } from '../../../../protocol/ui-bridge/shell.mts';
import { getBridge } from '../../bridge';
import type { ServicesSaveResult } from '../../bridge/services';
import { failureLine } from '../../domain/errorText';
import i18next from '../../i18n';
import { isLoopback } from './fields';

/** The command field as argv: whitespace splits, a quoted span stays whole and loses its quotes. */
function splitCommand(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let has = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

/** One argument as splitCommand reads it back: bare, in the quotes it does not hold, or, holding both, as adjacent quoted spans. */
function quoteArg(a: string): string {
  if (a !== '' && !/[\s"']/.test(a)) return a;
  if (!a.includes('"')) return `"${a}"`;
  if (!a.includes("'")) return `'${a}'`;
  return a
    .split(/(["'])/)
    .filter(Boolean)
    .map((p) => (p === '"' ? `'"'` : p === "'" ? `"'"` : `'${p}'`))
    .join('');
}

/** argv back into the field, quoting what splitCommand would otherwise split or strip. */
function joinCommand(argv: string[]): string {
  return argv.map(quoteArg).join(' ');
}

export const SERVICE_NAME: Record<ServiceId, string> = {
  get tts() { return i18next.t('settingsItems:options.voice_provider.gsv_remote'); },
  get tts_api() { return i18next.t('settingsItems:options.voice_provider.gsv_api'); },
  get tts_openai() { return i18next.t('settingsItems:options.voice_provider.openai_speech'); },
  get tts_breeze() { return i18next.t('settingsItems:options.voice_provider.breeze_api'); },
  get motion() { return i18next.t('settings:rows.svc_motion'); },
  get mocap() { return i18next.t('settings:rows.svc_mocap'); },
  get llm() { return i18next.t('settings:rows.svc_llm'); },
};

/** The card's row id, which is also its draft key. */
export const serviceRow = (id: ServiceId) => `svc_${id}`;
const ROW_SERVICE: ReadonlyMap<string, ServiceId> = new Map(SERVICE_IDS.map((id) => [serviceRow(id), id]));
export const serviceOf = (row: string): ServiceId | null => ROW_SERVICE.get(row) ?? null;

/** Whether applying these drafts needs agentd: the service cards and the voice interface drafted with one save through the shell, which runs without it. */
export const draftNeedsAgentd = (ids: readonly string[]): boolean => ids.some((id) => !serviceOf(id) && id !== 'voiceProvider');

/** A record as the card's fields hold it: the command as typed. */
export type ServiceDraft = Omit<ServiceRecord, 'command'> & { command: string };

export const draftOf = (r: ServiceRecord): ServiceDraft => ({ ...r, command: joinCommand(r.command) });

/** What a draft saves: the fields without the blanks around them, the command as argv, in one key order. */
export function recordOf(d: ServiceDraft): ServiceRecord {
  return { mode: d.mode, url: d.url.trim(), ssh_host: d.ssh_host.trim(), start_script: d.start_script.trim(), command: splitCommand(d.command), cwd: d.cwd.trim() };
}

const VOICE_SERVICES: readonly ServiceId[] = ['tts', 'tts_api', 'tts_openai', 'tts_breeze'];

/** The shell's localNetworkURL (config.ts): loopback, RFC1918, Tailscale's 100.64/10 and .local. */
function localNetwork(u: URL): boolean {
  const host = u.hostname.replace(/\.$/, '').toLowerCase();
  if (host === 'localhost' || host === '[::1]' || host.endsWith('.local')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = m.slice(1).map(Number) as [number, number];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** The field that keeps service `id`'s record from being saved, and why; null when it can be. */
export function problem(d: ServiceRecord, id: ServiceId): ['url' | 'ssh_host' | 'command', string] | null {
  if (d.mode === 'off' || d.mode === 'app') return null;
  if (!d.url.trim()) return ['url', i18next.t('settings:services.problem.urlEmpty')];
  let u: URL | null = null;
  try {
    u = new URL(d.url);
  } catch {
    // stays null
  }
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return ['url', i18next.t('settings:services.problem.scheme')];
  // The shell and agentd refuse these too.
  if (u.username || u.password || u.search || u.hash) return ['url', i18next.t('settings:services.problem.parts')];
  if (d.mode === 'url') {
    // The shell's https rule: a key and the text would travel in the clear. The other modes' loopback address is local anyway.
    if ((id === 'llm' || VOICE_SERVICES.includes(id)) && u.protocol === 'http:' && !localNetwork(u)) return ['url', i18next.t('settings:services.problem.https')];
    return null;
  }
  if (!isLoopback(d.url) || !u.port) return ['url', i18next.t('settings:services.problem.loopback')];
  if (d.mode === 'ssh' && !d.ssh_host) return ['ssh_host', i18next.t('settings:services.problem.sshHost')];
  if (d.mode === 'local' && d.command.length === 0) return ['command', i18next.t('settings:services.problem.command')];
  return null;
}

type SaveError = Exclude<Extract<ServicesSaveResult, { ok: false }>['error'], 'invalid_record' | 'declined' | 'disk_full'>;

/** A field the check or the shell refused, with its reason. */
export interface ServiceRejected { field: string; message: string }

type ServiceApplied =
  | { ok: true; record: ServiceRecord; tokenCleared: boolean }
  /** `message` null: the user declined the shell's confirm. */
  | { ok: false; message: string | null; rejected?: ServiceRejected };

/** Saves one card's draft through `services.save`, which restarts the service and the backend. */
export async function applyService(id: ServiceId, draft: ServiceDraft): Promise<ServiceApplied> {
  const record = recordOf(draft);
  // agentd appends /v1/audio/speech to this address, so the /v1 a provider's base URL ends in would come twice.
  if (id === 'tts_openai') record.url = record.url.replace(/\/v1\/?$/, '');
  const fail = (why: string, rejected?: ServiceRejected): ServiceApplied => ({ ok: false, message: i18next.t('settings:services.notSaved', { name: SERVICE_NAME[id], why }), rejected });
  const bad = problem(record, id);
  if (bad) return fail(bad[1], { field: bad[0], message: bad[1] });
  let r: ServicesSaveResult;
  try {
    r = await getBridge().services.save(id, record);
  } catch {
    return fail(i18next.t('settings:services.noReply'));
  }
  if (r.ok) return { ok: true, record, tokenCleared: r.ttsTokenCleared === true };
  if (r.error === 'declined') return { ok: false, message: null };
  if (r.error === 'invalid_record') return fail(r.message, { field: r.field, message: r.message });
  if (r.error === 'disk_full') return fail(failureLine({ code: r.error }));
  const reason: SaveError = r.error;
  return fail(i18next.t(`settings:services.saveReason.${reason}`));
}
