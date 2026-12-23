// Shared agentd request helper: body defaults and the thrown error shape every page uses.
import { AGENTD_ROUTES, type AgentJobRequestRequest, type AgentJobResponse, type CharacterBindingResponse, type ObservationMeetingStateResponse, type ObservationQuietResponse } from './agentd-routes.generated';
import { getBridge } from './index';
import type { AgentdHeaders, AgentdResponse, HttpMethod, PickedHandle } from './protocol';
import type { ActiveRun, Task } from '../domain';
import { meeting, quiet, runCancel } from '../domain/bodies';
import { isoToMsOrNull } from '../domain/units';
import type {
  WireBreezeReference, WireBreezeVoice, WireCharacterVoice, WireVoice, WireVoiceBaseModel, WireVoiceModels, WireVoicePreview,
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

/** The `:param` values when `path` fits the route template `pattern`, else null. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split('/');
  const s = path.split('/');
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    const seg = p[i] ?? '';
    const val = s[i] ?? '';
    if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(val);
    else if (seg !== val) return null;
  }
  return params;
}

/** True when the path is one of a route's `noBody` templates; a body sent there would stay on the keep-alive connection. */
export function noBody(method: HttpMethod, path: string): boolean {
  const route = path.split('?')[0] ?? '';
  return AGENTD_ROUTES.some((r) => r.method === method && (r.noBody ?? []).some((t) => matchPath(t, route) !== null));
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
  return getBridge().agentd.request<T>(method, path, sent, headers);
}

/** agentd call; resolves with the 2xx body (null on a 204), else throws AgentdCallError whose message is the backend detail for a toast. */
export async function call<T>(method: HttpMethod, path: string, body?: unknown, headers?: AgentdHeaders): Promise<T> {
  const res = await request<T>(method, path, body, headers);
  if (res.status < 200 || res.status >= 300 || (res.body == null && res.status !== 204)) {
    const message = res.error?.detail ?? res.error?.code ?? `HTTP ${res.status}`;
    throw new AgentdCallError(res.status, res.error?.code ?? `http_${res.status}`, res.error?.detail, res.body, message);
  }
  return res.body as T;
}

export const get = <T>(path: string) => call<T>('GET', path);
export const post = <T>(path: string, body?: unknown, headers?: AgentdHeaders) => call<T>('POST', path, body, headers);
export const put = <T>(path: string, body?: unknown) => call<T>('PUT', path, body);
export const patch = <T>(path: string, body?: unknown) => call<T>('PATCH', path, body);
export const del = <T>(path: string, body?: unknown) => call<T>('DELETE', path, body);

/** 免打扰 until `untilMs`, null ends it; resolves with the end agentd keeps (main and stack). */
export const setQuiet = (untilMs: number | null) =>
  put<ObservationQuietResponse>('/observation/quiet', quiet(untilMs)).then((r) => isoToMsOrNull(r.quiet_until));

/** 开会 on or off; resolves with the switch as agentd keeps it (main and stack). */
export const setMeeting = (on: boolean) => put<ObservationMeetingStateResponse>('/observation/meeting', meeting(on)).then((r) => r.meeting);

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

/** The Breeze model library: every catalog model and imported file, the download and the current model. */
export const readVoiceModels = () => get<WireVoiceModels>('/voice/models');

/** Starts downloading a catalog model from the source `voice_model_source` names; 409 busy while another download or import runs. */
export const downloadVoiceModel = (id: string) => post<WireVoiceModels>('/voice/models/download', { id });

/** Stops the running download; what it fetched stays for the next download to go on from. */
export const cancelVoiceModel = () => post<WireVoiceModels>('/voice/models/cancel');

/** Makes an installed model the one Breeze speaks with; no restart. */
export const activateVoiceModel = (id: string) => post<WireVoiceModels>('/voice/models/activate', { id });

/** Her Breeze reference clips in `language`, her package's first (main surface only). */
export const readBreezeReferences = (character: string, language: string) =>
  get<{ references: WireBreezeReference[] }>(`/characters/${seg(character)}/voice/references?${new URLSearchParams({ language }).toString()}`).then((r) => r.references);

/** Her Breeze parameters and the defaults the unset ones take (main surface only). */
export const readBreezeVoice = (character: string) => get<WireBreezeVoice>(`/characters/${seg(character)}/voice/breeze`);

/** Synthesizes a short line on `url` (or the running address) without playing it (main surface only). */
export const testVoice = (body: { url?: string; token?: string }) => post<WireVoiceTest>('/voice/test', body);

/** The voice a character speaks with, from her effective binding; null when neither her package nor the user names one (main surface only). */
export const readVoiceBinding = (character: string) =>
  get<CharacterBindingResponse>(`/characters/${seg(character)}/binding`).then((b) => (b.voice ? { voiceId: b.voice.voice_id, language: b.voice.language } : null));

/** Her voice tuning, its language and the TTS profiles she can speak with (main surface only). */
export const readCharacterVoice = (character: string) => get<WireCharacterVoice>(`/characters/${seg(character)}/voice`);

/** Synthesizes `text` (1–200 characters) in her voice with `tuning`, returned as PCM without playing it (main surface only). */
export const previewVoice = (body: { character: string; text: string; tuning: WireVoiceTuning }) => post<WireVoicePreview>('/voice/preview', body);

/** A reference clip of one of her profiles (main surface only). */
export const readVoiceReference = (character: string, profile: string, id: string) =>
  get<WireVoiceReference>(`/voice/reference?${new URLSearchParams({ character, profile, id }).toString()}`);

/** Idempotency-Keys of the jobs agentd may have taken without the page hearing back, by sent body; `at` ms of the first send. */
const unanswered = new Map<string, { key: string; at: number }>();
/** The same text sent later than this is a new job: under the old key agentd would answer with the old one and run nothing. */
const RESEND_MS = 10 * 60_000;

/** POST /agent/jobs. The same job sent again after a lost answer keeps its key, so agentd does not make it twice. */
export async function postJob(body: AgentJobRequestRequest): Promise<AgentJobResponse> {
  const text = JSON.stringify(body);
  const now = Date.now();
  for (const [sent, { at }] of unanswered) if (now - at > RESEND_MS) unanswered.delete(sent);
  const key = unanswered.get(text)?.key ?? crypto.randomUUID();
  if (!unanswered.has(text)) unanswered.set(text, { key, at: now });
  try {
    const job = await post<AgentJobResponse>('/agent/jobs', body, { 'Idempotency-Key': key });
    unanswered.delete(text);
    return job;
  } catch (e) {
    // agentd replays a refusal (below 500) under its key; it runs a failed one again.
    if (e instanceof AgentdCallError && e.status > 0 && e.status < 500) unanswered.delete(text);
    throw e;
  }
}

/** Stops a task through its job, its character ledger row or else `run`; false when the job had already ended. */
export async function stopWork(t: Pick<Task, 'job_id' | 'target' | 'task_id'>, run: Pick<ActiveRun, 'run_id' | 'generation'> | undefined): Promise<boolean> {
  if (t.job_id) return (await post<{ cancelled: boolean }>(`/agent/jobs/${seg(t.job_id)}/cancel`, {})).cancelled;
  if (t.target === 'character' && t.task_id) await post(`/tasks/${seg(t.task_id)}/cancel`, {});
  else await post(`/agent/runs/${seg(run!.run_id)}/cancel`, runCancel(run!));
  return true;
}
