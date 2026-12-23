// agentd wire shapes for character state, runtime, diagnostics and trace (see index.ts).
import type {
  CharacterModelsResponse, CharacterRuntimeRequestRequest, CharacterRuntimeResponse, CharacterStateHistoryResponse, CharacterStateResponse,
  CharacterVoiceBreezeResponse, CharacterVoiceRequestRequest, CharacterVoiceResponse, DiagStateResponse, StateResponse, TraceTurnsResponse,
  VoiceBaseResponse, VoiceModelsResponse, VoiceReferencesResponse, VoiceResetResponse, VoiceTestResultResponse,
} from '../../bridge/agentd-routes.generated';

export type WireCharacterState = CharacterStateResponse;

export type WireStatePoint = CharacterStateHistoryResponse['items'][number];

/** settings.py ROUTES: the purposes that can run on their own kernel. */
export type WireRoutePurpose = keyof CharacterRuntimeResponse['routes'];

/** A reasoning effort a kernel's model takes. */
export type WireEffortLevel = NonNullable<CharacterRuntimeRequestRequest['effort']>;

/** One `routes` entry. null model: the main model on the main kernel, else the kernel's own; null effort: the product default. */
export type WireRoute = NonNullable<NonNullable<CharacterRuntimeRequestRequest['routes']>[WireRoutePurpose]>;

/** `default` marks the one the kernel runs when the saved model is ''. */
export type WireKernelModel = CharacterModelsResponse['models'][number];

export type WireKernelModels = CharacterModelsResponse;

/** settings.py DEFAULTS: the keys PUT /character/runtime takes; a purpose without a `routes` entry follows the main kernel. */
export type WireRuntimeSettings = Required<CharacterRuntimeRequestRequest>;

export type WireRuntimePublic = CharacterRuntimeResponse;

/** kernel_login.py public(): the sign-in started in the app. */
export type WireProductLogin = CharacterRuntimeResponse['product_login'];

/** usage.py today() row (total and each by_call / by_channel entry). */
export type WireUsage = NonNullable<DiagStateResponse['budget']['model']>['by_call'][string];

/** A /diag/state block; one a page builds itself has no updated_at. */
type DiagBlock<T extends { updated_at: string }> = Omit<T, 'updated_at'> & Partial<Pick<T, 'updated_at'>>;

export type WireDiagBudget = DiagBlock<DiagStateResponse['budget']>;

/** `threshold` is the 主动程度 bar a proactive line must reach; `waiting` is {category: the events its refused lines wait for}. */
export type WireDiagGate = DiagBlock<DiagStateResponse['gate']>;

export type WireDiagTurn = DiagBlock<DiagStateResponse['turn']>;

export type WireDiagHooks = DiagBlock<DiagStateResponse['hooks']>;

/** retry_after_s: seconds left of the TTS negative cache, null when none. */
export type WireVoice = VoiceResetResponse['tts'];

export type WireVoiceModel = VoiceModelsResponse['models'][number];

/** The running download or import, or the last one when it failed. */
export type WireVoiceModelJob = NonNullable<VoiceModelsResponse['job']>;

export type WireVoiceModels = VoiceModelsResponse;

export type WireBreezeReference = VoiceReferencesResponse['references'][number];

/** null takes the engine's default, a null seed is random per line; instructions holds only the ones the user changed. */
export type WireBreezeTuning = CharacterVoiceBreezeResponse['tuning'];

export type WireBreezeVoice = CharacterVoiceBreezeResponse;

/** voice_provider.py base_wire's download fields, which the guide also reads off the Breeze library (breezeBase). */
export type WireVoiceBase = Pick<VoiceBaseResponse, 'state' | 'fraction' | 'bytes_done' | 'bytes_total' | 'reason'>;

export type WireVoiceBaseModel = VoiceBaseResponse;

export type WireVoiceTest = VoiceTestResultResponse;

/** Every key is there, null follows the profile's default. */
export type WireVoiceTuning = CharacterVoiceResponse['tuning'];

/** id '' is the voice's own default profile. */
export type WireVoiceProfile = CharacterVoiceResponse['service']['profiles'][number];

export type WireGsvApiVoice = NonNullable<CharacterVoiceResponse['gsv_api']>;

export type WireOpenaiVoice = NonNullable<CharacterVoiceResponse['openai_speech']>;

export type WireCharacterVoice = CharacterVoiceResponse;

export type WireCharacterVoiceSave = CharacterVoiceRequestRequest;

/** POST /voice/preview (no response schema: the voice pack owns it): times in ms, pcm_base64 s16le mono at sample_rate, null when it failed. */
export interface WireVoicePreview {
  ok: boolean;
  reason: string | null;
  first_audio_ms: number | null;
  total_ms: number | null;
  audio_ms: number | null;
  rtf: number | null;
  sample_rate: number | null;
  pcm_base64: string | null;
}

/** GET /voice/reference (no response schema: raw audio): the reference clip, s16le mono. */
export interface WireVoiceReference {
  sample_rate: number;
  pcm_base64: string;
}

export type WireDiagConnections = DiagBlock<DiagStateResponse['connections']>;

/** observation_state (GET /state observation). */
export type WireObservation = StateResponse['observation'];

export type WireTraceTurn = TraceTurnsResponse['turns'][number];

export type WireDiagVoice = DiagBlock<DiagStateResponse['mouth_voice']>;

/** GET /diag/state and the first item, `state`, of the diag stream; its `blocks` items hold some of the blocks. */
export type WireDiagState = DiagStateResponse;

/** personal/brief_day.py `_error` (GET /brief/day has no response schema: the daily_brief pack owns it); each error `items.err` counts today, by time. */
export interface WireBriefError {
  kind: 'task' | 'run' | 'turn' | 'session';
  id: string;
  at: number;
  title: string | null;
  reason: string | null;
  task_id: string | null;
  run_id: string | null;
  turn_id: string | null;
  trace_id: string | null;
  session_id: string | null;
}

/** GET /brief/day `reminders`: the day's commitments due that day and not cancelled, by time; `due_at` unix seconds. */
export interface WireBriefReminder {
  title: string;
  due_at: number;
  state: 'armed' | 'triggered' | 'fulfilled' | 'missed';
}
