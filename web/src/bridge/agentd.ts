// Shared agentd request helper: body defaults and the thrown error shape every page uses.
import { AGENTD_ROUTES } from './agentd-routes.generated';
import { getBridge } from './index';
import type { AgentdHeaders, AgentdResponse, HttpMethod, PickedHandle } from './protocol';
import type { WireComponents } from './components';
import { meeting, paused, quiet } from '../domain/bodies';
import { isoToMsOrNull } from '../domain/units';
import type {
  WireBreezeReference, WireBreezeTuning, WireBreezeVoice, WireCharacterVoice, WireCharacterVoiceSave, WireVoice, WireVoiceBaseModel, WireVoiceModelJob, WireVoiceModels, WireVoicePreview,
  WireVoiceReference, WireVoiceTest, WireVoiceTuning,
} from '../domain/wire';

/** 409 codes meaning someone else changed the row first; reload and show CONFLICT_TEXT. agentd's other 409 codes are refusals. */
const CONFLICT_CODES: ReadonlySet<string> = new Set([
  'generation_mismatch',
  'already_decided',
  'expired',
  'cancelled',
  'abandoned',
  'interaction_version_changed',
  'delivery_version_changed',
  'delivery_revoked',
  'version_conflict',
  'busy',
  'run_changed',
  'run_finished',
  'character_changed',
  'goal_version_changed',
  'revision_conflict',
  'cascade_changed',
  'continuation_changed',
  'stale_line',
  'stale_generation',
  'interaction_cancelled',
  'interaction_character_changed',
  'delivery_superseded',
  'delivery_already_decided',
  'delivery_owner_changed',
]);

/** Status-0 codes of a request the bridge refused to send. `offline` is not one: it alone means agentd is unreachable. */
export const BRIDGE_REFUSED: ReadonlySet<string> = new Set([
  'invalid_method',
  'invalid_path',
  'unclassified_route',
  'route_class',
  'surface_not_allowed',
  'invalid_body',
  'invalid_headers',
  'invalid_files',
  'handle_required',
  'declined',
]);

/** True when the path is one of a route's `noBody` templates; a body sent there would stay on the keep-alive connection. */
export function noBody(method: HttpMethod, path: string): boolean {
  const route = path.split('?')[0] ?? '';
  return AGENTD_ROUTES.some((r) => r.method === method
    && (r.noBody ?? []).some((t) => new RegExp(`^${t.replace(/:[A-Za-z_]\w*/g, '[^/]+')}$`).test(route)));
}

/** One path segment (ids such as `own:…` or `job:…`). The colon stays literal: /sessions does not unquote and matches `own:` as is. */
export const seg = (id: string): string => encodeURIComponent(id).replace(/%3A/gi, ':');

/** A non-2xx reply or a request the bridge did not complete. `body` is agentd's whole error JSON (409 extras such as `current_version` live there); null when status is 0. */
export class AgentdCallError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: string;
  readonly body: unknown;
  constructor(status: number, code: string, detail: string | undefined, body: unknown, message: string) {
    super(message);
    this.name = 'AgentdCallError';
    this.status = status;
    this.code = code;
    if (detail != null) this.detail = detail;
    this.body = body;
  }
}

/** Someone else changed what the call wrote: an agentd error with a CONFLICT_CODES code, whatever its status. */
export const isConflict = (e: unknown): boolean => e instanceof AgentdCallError && CONFLICT_CODES.has(e.code);

/** Raw bridge request with the body defaults: POST/PUT/PATCH without a body send `{}` except on `noBody` routes; GET and DELETE send none. */
export function request<T>(method: HttpMethod, path: string, body?: unknown, headers?: AgentdHeaders): Promise<AgentdResponse<T>> {
  const sent = body === undefined && (method === 'POST' || method === 'PUT' || method === 'PATCH') && !noBody(method, path) ? {} : body;
  const agentd = getBridge().agentd;
  return headers ? agentd.request<T>(method, path, sent, headers) : agentd.request<T>(method, path, sent);
}

/** agentd call; resolves with the 2xx body, else throws AgentdCallError whose message is the backend detail for a toast. */
export async function call<T>(method: HttpMethod, path: string, body?: unknown, headers?: AgentdHeaders): Promise<T> {
  const res = await request<T>(method, path, body, headers);
  if (res.status < 200 || res.status >= 300 || res.body == null) {
    const message = res.error?.detail ?? res.error?.code ?? `HTTP ${res.status}`;
    throw new AgentdCallError(res.status, res.error?.code ?? `http_${res.status}`, res.error?.detail, res.body, message);
  }
  return res.body;
}

export const get = <T>(path: string) => call<T>('GET', path);
export const post = <T>(path: string, body?: unknown, headers?: AgentdHeaders) => call<T>('POST', path, body, headers);
export const put = <T>(path: string, body?: unknown) => call<T>('PUT', path, body);
export const patch = <T>(path: string, body?: unknown) => call<T>('PATCH', path, body);
export const del = <T>(path: string, body?: unknown) => call<T>('DELETE', path, body);

/** 免打扰 until `untilMs`, null ends it; resolves with the end agentd keeps (main and stack). */
export const setQuiet = (untilMs: number | null) =>
  put<{ quiet_until: string | null }>('/observation/quiet', quiet(untilMs)).then((r) => isoToMsOrNull(r.quiet_until));

/** 开会 on or off; resolves with the switch as agentd keeps it (main and stack). */
export const setMeeting = (on: boolean) => put<{ meeting: boolean }>('/observation/meeting', meeting(on)).then((r) => r.meeting);

/** Pauses observation for `minutes`, 0 resumes it; resolves with the end agentd keeps (main surface only). */
export const setObservationPaused = (minutes: number) =>
  put<{ paused_until: string | null }>('/observation/paused', paused(minutes)).then((r) => isoToMsOrNull(r.paused_until));

/** Clears the TTS negative cache and probes the voice again (main surface only). */
export const resetVoice = () => post<{ tts: WireVoice }>('/voice/reset');

/** The GPT-SoVITS base model under any engine: how far it is, its version and the old versions beside it (Breeze's models are readVoiceModels'). */
export const readVoiceBase = () => get<WireVoiceBaseModel>('/voice/base');

/** Starts the TTS base model's download, going on from what an earlier one left. */
export const retryVoiceBase = () => post<WireVoiceBaseModel>('/voice/base/retry');

/** Stops the TTS base model's download; it reads as not downloaded again (main and stack). */
export const cancelVoiceBase = () => post<WireVoiceBaseModel>('/voice/base/cancel');

/** Copies the TTS base model's files from a picked folder, checked like a download (main and stack). */
export const importVoiceBase = (folder: PickedHandle) => post<WireVoiceBaseModel>('/voice/base/import', { folder });

/** Deletes the base model's current version; under GPT-SoVITS built in, replies are text only until it is back. 409 busy while it downloads or imports. */
export const deleteVoiceBase = () => del<WireVoiceBaseModel>('/voice/base');

/** Deletes one old version of the base model (main and stack). */
export const deleteOldVoiceBase = (version: string) => del<WireVoiceBaseModel>(`/voice/base/old/${seg(version)}`);

/** The Breeze model library: every catalog model and imported file, the download and the current model. */
export const readVoiceModels = () => get<WireVoiceModels>('/voice/models');

/** Starts downloading a catalog model from the source `voice_model_source` names; 409 busy while another download or import runs. */
export const downloadVoiceModel = (id: string) => post<WireVoiceModels>('/voice/models/download', { id });

/** Stops the running download; what it fetched stays for the next download to go on from. */
export const cancelVoiceModel = () => post<WireVoiceModels>('/voice/models/cancel');

/** Starts copying a picked .gguf file into the library, the original left as it is; answers 202 with the job (state importing),
 *  which GET /voice/models then follows. 409 busy while another download or import runs. */
export const importVoiceModel = (file: PickedHandle) => post<{ job: WireVoiceModelJob }>('/voice/models/import', { path: file });

/** Makes an installed model the one Breeze speaks with; no restart. */
export const activateVoiceModel = (id: string) => post<WireVoiceModels>('/voice/models/activate', { id });

/** Deletes an installed model; with the current one gone she answers in text until another is set. */
export const deleteVoiceModel = (id: string) => del<WireVoiceModels>(`/voice/models/${seg(id)}`);

/** Her Breeze reference clips in `language`, her package's first (main surface only). */
export const readBreezeReferences = (character: string, language: string) =>
  get<{ references: WireBreezeReference[] }>(`/characters/${seg(character)}/voice/references?${new URLSearchParams({ language }).toString()}`).then((r) => r.references);

/** Adds a clip from a picked WAV file with what it says; 400 with too_short, too_long, no_text or unsupported_format (main surface only). */
export const addBreezeReference = (character: string, file: PickedHandle, text: string, language: string) =>
  post<WireBreezeReference>(`/characters/${seg(character)}/voice/references`, { path: file, text, language });

/** Deletes one of the clips the user added; her parameters after it (main surface only). */
export const deleteBreezeReference = (character: string, id: string) =>
  del<{ tuning: WireBreezeTuning }>(`/characters/${seg(character)}/voice/references/${seg(id)}`);

/** Her Breeze parameters and the defaults the unset ones take (main surface only). */
export const readBreezeVoice = (character: string) => get<WireBreezeVoice>(`/characters/${seg(character)}/voice/breeze`);

/** Saves her Breeze parameters; the next line takes them (main surface only). */
export const saveBreezeVoice = (character: string, tuning: WireBreezeTuning) =>
  put<{ tuning: WireBreezeTuning }>(`/characters/${seg(character)}/voice/breeze`, { tuning });

/** Synthesizes a short line on `url` (or the running address) without playing it (main surface only). */
export const testVoice = (body: { url?: string; token?: string }) => post<WireVoiceTest>('/voice/test', body);

/** Stores a voice interface's token for the running agentd and later starts: the 口型同步接口's without `service` (main surface only). */
export const saveVoiceToken = (token: string, service?: 'tts_api' | 'tts_openai' | 'tts_breeze') => post<{ ok: true }>('/voice/token', service ? { token, service } : { token });

/** The voice a character speaks with, from her effective binding; null when neither her package nor the user names one (main surface only). */
export const readVoiceBinding = (character: string) =>
  get<{ voice: { voice_id: string; language: string } | null }>(`/characters/${seg(character)}/binding`).then((b) => (b.voice ? { voiceId: b.voice.voice_id, language: b.voice.language } : null));

/** One item of her package's official profile, its value as the package has it; null where the package has none. */
export interface ProfileField {
  key: string;
  label: string;
  value: string | null;
}

/** Her package's official profile items and personnel records; both empty for a package without game data (main surface only). */
export const readCharacterProfile = (character: string) => get<{ fields: ProfileField[]; records: string[] }>(`/characters/${seg(character)}/profile`);

/** Her voice tuning, its language and the TTS profiles she can speak with (main surface only). */
export const readCharacterVoice = (character: string) => get<WireCharacterVoice>(`/characters/${seg(character)}/voice`);

/** Saves her voice tuning, and her voice on the GPT-SoVITS or OpenAI 兼容接口 when sent (main surface only). */
export const saveCharacterVoice = (character: string, body: WireCharacterVoiceSave) =>
  put<Pick<WireCharacterVoice, 'tuning' | 'gsv_api' | 'openai_speech'>>(`/characters/${seg(character)}/voice`, body);

/** Synthesizes `text` (1–200 characters) in her voice with `tuning`, returned as PCM without playing it (main surface only). */
export const previewVoice = (body: { character: string; text: string; tuning: WireVoiceTuning }) => post<WireVoicePreview>('/voice/preview', body);

/** A reference clip of one of her profiles (main surface only). */
export const readVoiceReference = (character: string, profile: string, id: string) =>
  get<WireVoiceReference>(`/voice/reference?${new URLSearchParams({ character, profile, id }).toString()}`);

/** The component store's installed components, the signed index and the install jobs (main surface only). */
export const readComponents = () => get<WireComponents>('/components');

/** Fetches the component index again. */
export const refreshComponents = () => post<WireComponents>('/components/refresh');

/** Starts installing an index entry; answers 202 with GET /components' body. */
export const installComponent = (id: string, version: string) => post<WireComponents>('/components/install', { id, version });

/** Drops an installed component from the store. */
export const removeComponent = (id: string) => post<WireComponents>('/components/remove', { id });
