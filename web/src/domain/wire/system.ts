// agentd wire shapes for character state, runtime, diagnostics and trace (see index.ts).

/** server.py:1407-1415, character_state.py:156-157; GET /character/state. */
export interface WireCharacterState {
  character_id: string | null;
  energy: number | null;
  valence: number | null;
  engagement: number | null;
  activity: string | null;
  labels: { energy: string; mood: string; engagement: string } | null;
  causes: Array<{
    attr: 'energy' | 'valence';
    cause: string;
    delta: number;
    at: string;
  }>;
  affects_behavior: boolean;
}

/** server.py:4662, character_state.py:170; GET /character/state/history → {items}. */
export interface WireStatePoint {
  at: number;
  energy: number;
  valence: number;
  cause: string | null;
}

/** discovery.py:164-168 installed runtime. */
export interface WireInstalledRuntime {
  backend: 'codex' | 'claude';
  runtime_source: 'local' | 'local_cli' | 'app_cli' | 'bundled';
  path: string;
  version: string;
  entry_supported: boolean;
  boundary_verified: boolean | null;
  reason: string | null;
  authenticated: boolean;
  auth_method?: string | null;
  [k: string]: unknown;
}

/** integration.py:313-324 available_backends row. */
export interface WireBackend {
  id: 'codex' | 'pi' | 'acp' | 'claude';
  title: string;
  available: boolean;
  reason: string | null;
}

/** settings.py ROUTES: the purposes that can run on their own kernel. */
export type WireRoutePurpose = 'chat' | 'background' | 'judge' | 'understand' | 'memory' | 'computer';

/** A reasoning effort a kernel's model takes. */
export type WireEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** A saved effort: null is the product default, 'inherit' the harness's own configuration. */
export type WireEffort = 'inherit' | WireEffortLevel;

/** One `routes` entry. null model: the main model on the main kernel, else the kernel's own; null effort: the product default, 'inherit' the harness's own. */
export interface WireRoute {
  backend: 'codex' | 'pi' | 'acp' | 'claude';
  /** ACP registry id of a local agent; set only when `backend` is acp. */
  acp_agent: string | null;
  model: string | null;
  effort: WireEffort | null;
}

/** One model of GET /character/models; `default` marks the one the kernel runs when the saved model is ''. */
export interface WireKernelModel {
  id: string;
  name: string;
  efforts: WireEffortLevel[];
  default_effort: WireEffortLevel | null;
  default: boolean;
}

/** GET /character/models?kernel=…[&acp_agent=…][&refresh=1]. */
export interface WireKernelModels {
  kernel: 'codex' | 'pi' | 'acp' | 'claude';
  models: WireKernelModel[];
  listed_at: number;
}

/** integration.py public() `routes` row; a row that follows the main kernel carries its backend and readiness. */
export interface WireRouteStatus extends WireRoute {
  follows_main: boolean;
  ready: boolean;
  error: string | null;
}

/** settings.py DEFAULTS: the 21 keys PUT /character/runtime takes. */
export interface WireRuntimeSettings {
  backend: 'codex' | 'pi' | 'acp' | 'claude';
  runtime_source: 'local' | 'bundled';
  executable: string | null;
  auth_source: 'existing_login' | 'api_key' | 'product_login' | 'local_no_auth';
  provider: string;
  model: string;
  /** The main session's effort, which chat, background and computer routes on the main kernel take too. */
  effort: WireEffort | null;
  /** Pi only. */
  max_budget_usd: number;
  scope_id: string | null;
  interactive_tools: boolean;
  history_retention: 'keep' | '7d' | '30d';
  web_access: 'off' | 'search' | 'search_and_fetch';
  /** Purposes on their own kernel; a purpose without an entry follows the main one. */
  routes: Partial<Record<WireRoutePurpose, WireRoute>>;
  /** null is off; fallback: the chat model answers while no kernel is ready. */
  /** ACP registry id; required when `backend` is acp. */
  acp_agent: string | null;
  acp_launcher: 'local' | 'npx' | 'uvx';
  /** Where bridged harnesses work; null is ~/AgenticComplex. */
  workspace_dir: string | null;
  /** auto: the language of the user's latest clear message; harness: no language instruction, the harness's own configuration decides. */
  reply_language: 'auto' | 'zh-Hans' | 'en' | 'ja' | 'harness';
  /** Pi only: an approval card before Pi's own bash, powershell, write and edit calls. */
  pi_tool_approval: boolean;
  /** Every kernel's cost (USD, unpriced calls estimated) or tokens a day before background calls stop; null is no cap. */
  daily_budget_usd: number | null;
  daily_token_cap: number | null;
  /** USD per million tokens an unpriced call is estimated at. */
  unpriced_usd_per_mtok: { input: number; output: number };
}

/** integration.py _pi_ready: the last Pi session with Pi's own tools, from its runner's ready frame. */
export interface WirePiSession {
  sdk_version: string;
  /** Pi's own tools this machine runs. */
  builtin_tools: string[];
  /** Tool -> why it is left out (bash_not_found, rg_not_found, fd_not_found, powershell_not_found). */
  builtin_tools_unavailable: Record<string, string>;
  /** The shells Pi found; powershell only on Windows. */
  shell: { bash: string | null; powershell: string | null };
  /** bash, powershell, write and edit wait for an approval card. */
  tool_approval: boolean;
  workspace_dir: string | null;
}

/** integration.py:369-376 public(); GET /character/runtime. */
export interface WireRuntimePublic extends WireRuntimeSettings {
  routes: Record<WireRoutePurpose, WireRouteStatus>;
  ready: boolean;
  error: string | null;
  auto_selected: boolean;
  available_backends: WireBackend[];
  installed_runtimes: WireInstalledRuntime[];
  selected_runtime: WireInstalledRuntime | null;
  busy: boolean;
  /** cost_limit_supported: the kernel stops a run at max_budget_usd; catalog_priced: Pi's catalog prices the main model. */
  capability_flags?: Record<string, boolean>;
  capabilities?: unknown;
  /** null until a Pi session with Pi's own tools has started in this agentd. */
  pi_session: WirePiSession | null;
  product_login: WireProductLogin;
}

/** kernel_login.py public(): the sign-in started in the app. */
export interface WireProductLogin {
  /** The sign-in running now; null when none runs. */
  pending: { backend: string; acp_agent: string | null } | null;
  /** The code the last sign-in failed with. */
  error: string | null;
  /** The kernel's own words for that failure (an ACP agent's refusal), when it gave some. */
  detail: string | null;
  /** Codex or Claude Code -> its probed app profile; a backend not probed yet is absent. */
  accounts: Record<string, { signed_in: boolean; email: string | null; plan: string | null }>;
}

/** usage.py today() row (total and each by_call / by_channel entry). */
export interface WireUsage {
  calls: number;
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  unpriced: number;
  incomplete?: number;
  failed?: number;
  cancelled?: number;
  local?: number;
  usage_missing?: number;
  pricing_unverified?: number;
  /** Unpriced calls at the unpriced_usd_per_mtok rate; apart from cost_usd. */
  estimated_usd?: number;
}

/** server.py:2810-2815 /diag/state budget block. */
export interface WireDiagBudget {
  screenshots: {
    used: number;
    reserved: number;
    released: number;
    limit: number;
  } | null;
  model:
    | (WireUsage & {
        by_call: Record<string, WireUsage>;
        by_channel: Record<string, WireUsage>;
        /** The day reached daily_budget_usd or daily_token_cap: background calls stop, the foreground runs on. */
        over_daily_cap?: boolean;
      })
    | null;
  redactions: { key: number; email: number; phone: number; private_key: number; card: number; id_card: number; ssn: number } | null;
  updated_at?: string;
}

/** character/gate.py `Gate.diag`. `threshold` is the 主动程度 bar a proactive line must reach; `waiting` is
 *  {category: the events its refused lines wait for}, e.g. `typing_stops`. */
export interface WireDiagGate {
  enabled: boolean;
  companion_mode: boolean;
  /** The quiet ranges in effect, [start, end] minutes of the day each; empty while quiet hours are off. */
  quiet_hours: [number, number][];
  meeting: boolean;
  fullscreen: boolean;
  user_speaking: boolean;
  focus: boolean;
  typing: boolean;
  /** user_now's stage: normal, quiet or offstage. */
  stage: string;
  /** A quiet period covers now, as agentd's gate counts it. */
  quiet_now: boolean;
  threshold: number;
  waiting: Record<string, string[]>;
  today: number;
  blocked_today: number;
  updated_at?: string;
}

/** server.py:2711-2728 /diag/state turn block; phases_ms is {phase: ms}. */
export interface WireDiagTurn {
  turn_id: string | null;
  trace_id: string | null;
  source: string | null;
  generation: number | null;
  phase: string | null;
  phases_ms: Record<string, number>;
  /** Completed lines checked against the reply language since agentd started; mismatched: clearly in another language. */
  language: { lines: number; mismatched: number };
  updated_at?: string;
}

/** server.py:2764-2789 /diag/state hooks block. */
export type WireDiagHooks = { claude: { installed: boolean | null; last_at: string | null }; updated_at?: string };

/** voice_provider.py VoiceState.wire; POST /voice/reset answers `{tts: WireVoice}`. retry_after_s: seconds left of the TTS negative cache, null when none. */
export interface WireVoice {
  provider: 'remote-ws' | 'local-gsv' | 'local-breeze' | 'breeze-api' | 'gsv-api' | 'openai-speech' | 'none';
  state: 'unknown' | 'probing' | 'ready' | 'cold' | 'unreachable' | 'off';
  reason: string | null;
  retry_after_s: number | null;
  /** The base model's share on disk; only while reason is `base_downloading`. */
  fraction?: number | null;
  /** The absent base model's size, all files of its variant; only while reason is `base_absent`. */
  bytes_total?: number;
  /** The host names the absent base model downloads from, sorted; only while reason is `base_absent`. */
  sources?: string[];
}

/** One Breeze model of voice/breeze_models.py state(): a catalog model (precision is its id) or an imported .gguf (precision null,
 *  source "imported"). estimate_gib: its memory on this machine, graphics memory on Windows, memory on macOS. */
export interface WireVoiceModel {
  id: string;
  name: string;
  precision: string | null;
  bytes: number;
  estimate_gib: number;
  default: boolean;
  installed: boolean;
  current: boolean;
  /** "huggingface@<commit>", "hf_mirror@<commit>" or "imported"; null while not installed. */
  source: string | null;
}

/** The running download or import, or the last one when it failed. source: null while auto waits for Hugging Face's answer. */
export interface WireVoiceModelJob {
  id: string;
  source: 'huggingface' | 'hf_mirror' | null;
  fraction: number;
  bytes: number;
  state: 'downloading' | 'importing' | 'verifying' | 'failed';
  /** failed: disk_space | download | sha_mismatch | error:<exception type>. */
  reason: string | null;
}

/** GET /voice/models and every /voice/models write: the library, its download and the current model's id. */
export interface WireVoiceModels {
  models: WireVoiceModel[];
  job: WireVoiceModelJob | null;
  current: string | null;
}

/** voice/references.py list(): one Breeze reference clip of a character, her package's or one the user uploaded. */
export interface WireBreezeReference {
  id: string;
  name: string | null;
  text: string | null;
  source: 'package' | 'user';
  language?: string | null;
  created_at?: string | null;
  duration_s?: number | null;
  default: boolean;
  current: boolean;
}

/** A character's Breeze parameters (voice/tuning.py EMPTY_BREEZE); null takes the engine's default, a null seed is random per line.
 *  instructions holds only the emotion instructions the user changed, by language and emotion. */
export interface WireBreezeTuning {
  reference_id: string | null;
  emotion_strength: number | null;
  temperature: number | null;
  top_k: number | null;
  seed: number | null;
  instructions: Partial<Record<'zh' | 'en', Record<string, string>>> | null;
}

/** GET /characters/:id/voice/breeze: her parameters and the defaults the unset ones take. */
export interface WireBreezeVoice {
  tuning: WireBreezeTuning;
  defaults: { emotion_strength: number; instructions: Record<'zh' | 'en', Record<string, string>> };
}

/** voice_provider.py base_wire's download fields, which the guide also reads off the Breeze library (breezeBase). */
export interface WireVoiceBase {
  state: 'absent' | 'downloading' | 'verifying' | 'ready' | 'failed';
  fraction: number | null;
  bytes_done: number | null;
  bytes_total: number;
  reason: string | null;
}

/** voice_provider.py base_wire: the /voice/base routes' answer under any engine. */
export interface WireVoiceBaseModel extends WireVoiceBase {
  /** The manifest version, the name of its directory. */
  version: string;
  variant: 'v5turbo' | 'v5dev' | null;
  /** The running engine is gsv_cpp, which runs from it. */
  in_use: boolean;
  /** The version directories an earlier manifest left, with their bytes on disk and when each was last written (epoch seconds). */
  old: Array<{ version: string; bytes: number; modified: number }>;
}

/** POST /voice/test: times from the POST to the first audio and to complete; reason null on success. */
export interface WireVoiceTest {
  ok: boolean;
  first_audio_ms: number | null;
  total_ms: number | null;
  reason: string | null;
}

/** A character's voice tuning (GET/PUT /characters/:id/voice); every key is there, null follows the profile's default. */
export interface WireVoiceTuning {
  profile: string | null;
  postprocess: 'fix' | 'none' | null;
  reference_id: string | null;
  temperature: number | null;
  top_k: number | null;
  sample_steps: number | null;
  cfg_rate: number | null;
  /** 响度补偿 in dB, -12 to 12 in 0.5 steps; agentd applies it on her lines' playback, not in synthesis. */
  loudness_db: number | null;
}

/** One TTS profile of the character's voice; id '' is the voice's own default profile. */
export interface WireVoiceProfile {
  id: string;
  variant: 'v5dev' | 'v5turbo';
  postprocess: 'fix' | null;
  defaults: { temperature: number | null; top_k: number | null; sample_steps: number | null; cfg_rate: number | null };
  default_reference_id: string | null;
  references: Array<{ id: string; duration_s: number; text: string }>;
  /** The installed voice pack's version; null for a voice installed without one. */
  version: string | null;
}

/** A character's voice on the GPT-SoVITS 接口: weights and reference clip as the server names them (paths, or gsv.cpp/MLX voice names). */
export interface WireGsvApiVoice {
  gpt_weights: string;
  sovits_weights: string;
  ref_audio_path: string;
  prompt_text: string;
  prompt_lang: 'zh' | 'ja';
}

/** A character's voice on the OpenAI 兼容接口: the service's model and one of its voices. */
export interface WireOpenaiVoice {
  model: string;
  voice: string;
}

/** GET /characters/:id/voice. service.reason: no_voice, no_tts, unreachable, timeout or http_<n>; null when the profiles were read.
 *  gsv_api and openai_speech: her voice on those interfaces, null when never set; openai_voices: the OpenAI 兼容接口's voices. */
export interface WireCharacterVoice {
  tuning: WireVoiceTuning;
  language: string | null;
  service: { profiles: WireVoiceProfile[]; reason: string | null };
  gsv_api: WireGsvApiVoice | null;
  openai_speech: WireOpenaiVoice | null;
  openai_voices: string[];
}

/** PUT /characters/:id/voice: the tuning, and her voice on the interface in use when that is the GPT-SoVITS or OpenAI 兼容接口. */
export type WireCharacterVoiceSave = Pick<WireCharacterVoice, 'tuning'> & Partial<Pick<WireCharacterVoice, 'gsv_api' | 'openai_speech'>>;

/** POST /voice/preview: times in ms, pcm_base64 s16le mono at sample_rate, null when it failed. */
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

/** GET /voice/reference: the reference clip, s16le mono. */
export interface WireVoiceReference {
  sample_rate: number;
  pcm_base64: string;
}

/** diagnostics.py _diag_connections: the /diag/state connections block. */
export interface WireDiagConnections {
  agentd: { started_at: string; epoch: unknown };
  /** token_set: a TTS token is saved (never the token itself). processes: the local engine's gsv_server and text sidecar pids,
   *  null while that process does not run. breeze_model: the current Breeze model's id under breeze_cpp, else null; unloaded:
   *  local motion generation holds the graphics card with the Breeze model unloaded. */
  tts: {
    configured: boolean; result: string | null; at: string | null; token_set: boolean; processes: { server: number | null; sidecar: number | null };
    breeze_model: string | null; unloaded: boolean;
  } & WireVoice;
  browser: { last_message_at: string | null };
  avatar: { speech_readers: number; heartbeat_at: string | null };
  updated_at?: string;
}

/** server.py:1265-1272 observation_state (GET /state observation and its PUT replies). */
export interface WireObservation {
  paused_until: string | null;
  quiet_until: string | null;
  meeting: boolean;
  off: boolean;
}

/** server.py:2799-2808 /diag/state observation block. */
export interface WireDiagObservation extends WireObservation {
  policy_epoch: unknown;
  pending: Array<{
    request_id: string;
    window_id: unknown;
    mode: string;
    reason: string | null;
    waited_ms: number;
  }>;
  recent: Array<{
    request_id: string;
    mode: string;
    state: string;
    reason: string | null;
    at: string;
  }>;
  updated_at?: string;
}

/** trace_store.py:252-257; GET /trace/turns → {turns}. */
export interface WireTraceTurn {
  trace_id: string;
  turn_id: string;
  source: string;
  head: string | null;
  len: number | null;
  producers: string[];
  started_at: string;
  result: string;
  duration_ms: number;
  provider?: string | null;
  account_label?: string | null;
  model?: string | null;
  error_code?: string | null;
  turn_state?: string | null;
  turn_outcome?: string | null;
  conversation_id?: string | null;
}

type Stamped<T> = T & { updated_at: string };

type Conn = 'connected' | 'not_connected';

/** server.py `_diag_context`: what the last turn was given and what she sees now; text values are {len, head}. */
export interface WireContextBlock {
  items: Array<{ type: string; observation_id: string | null; at: string; reason?: string; expires_at: string | null; expired: boolean }>;
  window: { app: string | null; title: { len: number; head: string } | null } | null;
  activity: { activity: string; confidence: number; corrected: boolean; until: string | null; mode: string; state: string } | null;
  sources: { screenshots: Conn; window_text: Conn; page_text: Conn };
}

/** server.py `_diag_voice`. voice is null without a speech relay. */
export interface WireDiagVoice {
  mouth: 'busy' | 'idle';
  voice: string | null;
  muted: boolean;
  character_voice: boolean;
  avatar_visible: boolean;
  /** `at`: ISO time (server.py `_iso`). */
  speech_failed: { speech_id: string; reason: string | null; at: string } | null;
}

/** server.py `_diag_proactive`. */
export interface WireDiagProactive {
  focus: { category: string; dwell_s: number } | null;
  next_judge_at: string | null;
  held: 'companion_off' | null;
  last_judge: { backend: string; answers: unknown; at: string } | null;
  misses: number | null;
  factor: number | null;
}

/** server.py `_diag_rituals`. */
export interface WireDiagRituals {
  pending: string[];
  today: Array<{ at: string; [k: string]: unknown }>;
}

/** stage_times.py `diag()`: each main-line node's median time over the last `window_s` seconds; a node without samples is absent. */
export interface WireDiagStages {
  window_s: number;
  nodes: Record<string, { p50_ms: number; n: number }>;
}

/** spatial.py `diag()`; `running[].since` is ISO here. */
export interface WireDiagBehavior {
  running: Array<{ behavior_id: string; type: string; target: unknown; since: string }>;
  switches: { stay_in_place: boolean; sit_window_top: boolean; hold_window_edge: boolean; bust_framing?: boolean; hold_free_walks?: boolean };
  last_receipt: { behavior_id: string; phase: string; reason: string | null; detail: string | null; at: string } | null;
  capability_character: string | null;
  capabilities: Record<string, string | null> | null;
  unsupported: Record<string, number>;
  /** body_state.py `diag()`: the renderer's latest body_state, null while unknown. */
  body_state: {
    rev: number; holder: string | null; blocks: string[]; floor_seat: boolean;
    window_tops: { usable: number; total: number }; edges: { usable: number; total: number };
  } | null;
}

/** GET /diag/state and each `state` item of the diag stream (server.py `diag_state`): 16 blocks, each with updated_at. */
export interface WireDiagState {
  hooks: Stamped<WireDiagHooks>;
  turn: Stamped<WireDiagTurn>;
  mouth_voice: Stamped<WireDiagVoice>;
  gate: Stamped<WireDiagGate>;
  proactive: Stamped<WireDiagProactive>;
  observation: Stamped<WireDiagObservation>;
  body: Stamped<{ activity: string | null; mood: string | null }>;
  sessions: Stamped<{ sessions: Array<{ display_session: string; effective_state: string; observed_at: string; stale: boolean }> }>;
  budget: Stamped<WireDiagBudget>;
  connections: Stamped<WireDiagConnections>;
  context: Stamped<WireContextBlock>;
  behavior: Stamped<WireDiagBehavior>;
  character_state: Stamped<WireCharacterState>;
  interaction: Stamped<{
    name: string;
    model_every: number;
    proactive_speech: boolean;
    threshold: number;
    need_rate: number;
    focus_walk_probability: number;
  }>;
  rituals: Stamped<WireDiagRituals>;
  stages: Stamped<WireDiagStages>;
}

/** personal/brief_day.py `_error`; GET /brief/day `errors`: each item `items.err` counts today, by time. */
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
