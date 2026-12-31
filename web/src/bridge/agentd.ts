// Shared agentd request helper: body defaults and the thrown error shape every page uses.
import type { WatchWindow } from '../../../protocol/ui-bridge/desktop.mts';
import type { BotDriveResponse, BotSaveRequestRequest, CharacterBindingResponse, ObservationQuietResponse, PilotsResponse, WatchStateResponse, WorkCreatedResponse, WorkCreateRequestRequest, WorkStopResponse } from './agentd-routes.generated';
import { getBridge } from './index';
import type { AgentdHeaders, AgentdResponse, HttpMethod, PickedHandle } from './protocol';
import { quiet } from '../domain/bodies';
import { isConflict } from '../domain/errorText';
import type {
  WireBreezeReference, WireBreezeVoice, WireCharacterVoice, WireVoice, WireVoiceBaseModel, WireVoiceModels, WireVoicePreview,
  WireVoiceReference, WireVoiceTest, WireVoiceTuning,
} from '../domain/wire';

/** Status-0 codes of a request the bridge refused to send. `offline` is not one: it alone means agentd is unreachable. */
export const BRIDGE_REFUSED: ReadonlySet<string> = new Set([
  'invalid_method',
  'invalid_path',
  'unclassified_route',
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

/** One path segment (ids such as `own:…`). The colon stays literal: /sessions does not unquote and matches `own:` as is. */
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

/** What agentd itself wrote about a refusal; a conflict has the page's words, and a detail without a status is the shell's, in English. */
export const agentdDetail = (e: unknown): string | undefined =>
  e instanceof AgentdCallError && e.status > 0 && !isConflict(e) ? e.detail : undefined;

/** Raw bridge request; agentd reads a write without a body as `{}`. */
export function request<T>(method: HttpMethod, path: string, body?: unknown, headers?: AgentdHeaders): Promise<AgentdResponse<T>> {
  return getBridge().agentd.request<T>(method, path, body, headers);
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

/** 免打扰 until `untilMs`, Infinity for until it is ended; null ends it (main and stack). */
export const setQuiet = (untilMs: number | null) => put<ObservationQuietResponse>('/observation/quiet', quiet(untilMs));

/** Adds minutes to the round or the break of the focus session that runs now (stack surface only). */
export const extendFocus = (minutes: number) => post<{ ok: boolean }>('/focus/extend', { minutes });

/** 一起看 of `window`, in place of the one before; refused 409 `hidden` or `quiet`. */
export const startWatch = (window: WatchWindow) => post<WatchStateResponse>('/watch/start', { window });
export const stopWatch = () => post<WatchStateResponse>('/watch/stop');

export const readPilots = () => get<PilotsResponse>('/pilots');
export const takeBack = () => post<PilotsResponse>('/pilots/take-back');
export const forgetPilot = (program: string) => del<PilotsResponse>(`/pilots/allowed/${program}`);
export const saveBot = (bot: BotSaveRequestRequest) => post<PilotsResponse>('/pilots/bots', { ...bot });
export const removeBot = (id: string) => del<PilotsResponse>(`/pilots/bots/${id}`);
export const driveBot = (id: string) => post<BotDriveResponse>(`/pilots/bots/${id}/drive`);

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

/** Synthesizes a short line on the running voice without playing it (main surface only). */
export const testVoice = (body: { token?: string }) => post<WireVoiceTest>('/voice/test', body);

/** The voice a character speaks with, from her effective binding; null when neither her package nor the user names one (main surface only). */
export const readVoiceBinding = (character: string) =>
  get<CharacterBindingResponse>(`/characters/${seg(character)}/binding`).then((b) => (b.voice ? { voiceId: b.voice.voice_id, language: b.voice.language } : null));

/** Her voice tuning, its language and the TTS profiles she can speak with (main surface only). */
export const readCharacterVoice = (character: string) => get<WireCharacterVoice>(`/characters/${seg(character)}/voice`);

/** Synthesizes `text` (1–200 characters) in her voice with `tuning` and, under Breeze, `emotion`, returned as PCM without playing it (main surface only). */
export const previewVoice = (body: { character: string; text: string; tuning: WireVoiceTuning; emotion?: string }) => post<WireVoicePreview>('/voice/preview', body);

/** A reference clip of one of her profiles (main surface only). */
export const readVoiceReference = (character: string, id: string) =>
  get<WireVoiceReference>(`/voice/reference?${new URLSearchParams({ character, id }).toString()}`);

/** Idempotency-Keys of the work agentd may have taken without the page hearing back, by sent body; `at` ms of the first send. */
const unanswered = new Map<string, { key: string; at: number }>();
/** The same text sent later than this is new work: under the old key agentd would answer with the old piece and run nothing. */
const RESEND_MS = 10 * 60_000;

/** POST /work. The same work sent again after a lost answer keeps its key, so agentd does not begin it twice. */
export async function postWork(body: WorkCreateRequestRequest): Promise<WorkCreatedResponse> {
  const text = JSON.stringify(body);
  const now = Date.now();
  for (const [sent, { at }] of unanswered) if (now - at > RESEND_MS) unanswered.delete(sent);
  const key = unanswered.get(text)?.key ?? crypto.randomUUID();
  if (!unanswered.has(text)) unanswered.set(text, { key, at: now });
  try {
    const work = await post<WorkCreatedResponse>('/work', body, { 'Idempotency-Key': key });
    unanswered.delete(text);
    return work;
  } catch (e) {
    // agentd replays a refusal (below 500) under its key; it runs a failed one again.
    if (e instanceof AgentdCallError && e.status > 0 && e.status < 500) unanswered.delete(text);
    throw e;
  }
}

/** Stops a piece of work, whatever does it; false when it had ended already. */
export const stopWork = async (id: string) => (await post<WorkStopResponse>(`/work/${seg(id)}/stop`)).stopped;
