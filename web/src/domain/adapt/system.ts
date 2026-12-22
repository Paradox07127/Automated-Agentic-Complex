// agentd character, runtime, trace and diagnostics rows → domain objects.
// Pure functions: anything clock-dependent takes the clock as an argument.
import type { AgentdConnection, ProcessState, SupervisorTarget } from '../../bridge/protocol';
import i18next, { tKey } from '../../i18n';
import type { Turn } from '../context';
import type { TurnResult } from '../states';
import type { Budget, CharacterState, HeldLines, Health, ModelCall, RuntimeInfo, StatePoint, TurnNow } from '../system';
import { isoToMs, secToMs } from '../units';
import { voiceState } from '../voiceState';
import type {
  WireCharacterState,
  WireDiagBudget,
  WireDiagConnections,
  WireDiagGate,
  WireDiagTurn,
  WireRuntimePublic,
  WireStatePoint,
  WireTraceTurn,
  WireUsage,
} from '../wire';

// ---- character, diagnostics, kernel ----

export function fromCharacterState(w: WireCharacterState): CharacterState {
  return {
    character_id: w.character_id,
    affects_behavior: w.affects_behavior,
    energy: w.energy,
    valence: w.valence,
    engagement: w.engagement,
    labels: w.labels ?? { energy: '', mood: '', engagement: '' },
    activity: w.activity,
    causes: w.causes.map((c) => ({
      attr: c.attr,
      cause: c.cause,
      delta: c.delta,
      at: isoToMs(c.at),
    })),
  };
}

export function fromStatePoint(w: WireStatePoint): StatePoint {
  return {
    at: secToMs(w.at),
    energy: w.energy,
    valence: w.valence,
    cause: w.cause,
  };
}

/** Backends that run an installed CLI with its own login; Pi has neither. */
const CLI_BACKENDS: ReadonlySet<RuntimeInfo['id']> = new Set(['codex', 'claude']);

/** `/character/runtime` → one row per backend, plus the saved choice. */
export function fromRuntimePublic(w: WireRuntimePublic): {
  runtimes: RuntimeInfo[];
  selected: RuntimeInfo['id'];
  ready: boolean;
  error: string | null;
  busy: boolean;
} {
  const runtimes = w.available_backends.map((b): RuntimeInfo => {
    const cli = CLI_BACKENDS.has(b.id);
    // agentd runs only the configured program; another install of the same backend is never used in its place.
    const missing = w.backend === b.id && w.error === 'local_runtime_missing';
    const found = missing ? null :
      (w.selected_runtime && w.selected_runtime.backend === b.id ? w.selected_runtime : null) ??
      w.installed_runtimes.find((r) => r.backend === b.id && r.runtime_source !== 'bundled') ??
      w.installed_runtimes.find((r) => r.backend === b.id) ??
      null;
    return {
      id: b.id,
      name: b.title,
      path: found?.path ?? null,
      // Pi is no discovered CLI: its version is the SDK its last session ran.
      version: b.id === 'pi' ? (w.pi_session?.sdk_version ?? null) : (found?.version ?? null),
      entry_supported: cli ? (found?.entry_supported ?? false) : b.available,
      boundary_verified: found?.boundary_verified ?? null,
      // product_login runs the kernel in agentd's own profile; an account not probed yet is absent and not signed in.
      authenticated: !cli || (w.backend === b.id && w.auth_source === 'api_key') ? null
        : w.backend === b.id && w.auth_source === 'product_login' ? (w.product_login.accounts[b.id]?.signed_in ?? false)
        : (found?.authenticated ?? false),
      ...(found ? { runtime_source: found.runtime_source === 'bundled' ? 'bundled' : 'local' } : {}),
      ...(found && found.auth_method !== undefined ? { auth_method: found.auth_method } : {}),
      login_command: found?.login_command ?? null,
      available: b.available,
      reason: b.reason,
      ...(w.installed_runtimes_pending && !found && !b.available && b.reason !== 'plugin_off' ? { pending: true } : {}),
    };
  });
  return {
    runtimes,
    selected: w.backend,
    ready: w.ready,
    error: w.error,
    busy: w.busy,
  };
}

const TURN_RESULT: Readonly<Record<string, TurnResult>> = {
  completed: 'ok',
  text_generated: 'ok',
  open: 'running',
  blocked: 'skipped',
  unknown: 'unknown',
  failed: 'failed',
  interrupted: 'interrupted',
};

/** `/trace/turns` row; the list has no stages or marks. */
export function fromTraceTurn(w: WireTraceTurn): Turn {
  return {
    id: w.trace_id,
    turn_id: w.turn_id,
    head: w.head,
    len: w.len,
    producers: w.producers,
    started_at: isoToMs(w.started_at),
    source: w.source,
    result: TURN_RESULT[w.result] ?? 'unknown',
    trace_result: w.result,
    ...(w.turn_state ? { turn_state: w.turn_state } : {}),
    duration_ms: w.duration_ms,
    stages: [],
    marks: [],
  };
}

/** The label under `key` of protocol/i18n domain's `group`, or `id` itself when the table has none. */
const labelOr = (group: string, id: string): string => (i18next.exists(`domain:${group}.${id}`) ? tKey(`domain:${group}.${id}`) : id);

const modelCall = (key: string, u: WireUsage): ModelCall => ({
  label: labelOr('modelCall', key),
  calls: u.calls,
  input_tokens: u.input_tokens,
  cache_tokens: u.cache_creation_input_tokens + u.cache_read_input_tokens,
  output_tokens: u.output_tokens,
  cost_usd: u.cost_usd,
  unpriced: u.unpriced,
});

/** `/diag/state` budget block plus the gate counters. */
export function fromDiagBudget(budget: WireDiagBudget, gate: WireDiagGate): Budget {
  const m = budget.model;
  return {
    screenshots: budget.screenshots,
    gate: {
      today: gate.today,
      blocked_today: gate.blocked_today,
    },
    model: m
      ? {
          by_call: Object.fromEntries(Object.entries(m.by_call).map(([k, u]) => [k, modelCall(k, u)])),
          cost_usd: m.cost_usd,
          unpriced: m.unpriced,
        }
      : null,
  };
}

/** gate.waiting {category: events} → rows in words. */
export function fromWaiting(gate: WireDiagGate): HeldLines[] {
  return Object.entries(gate.waiting).map(([key, waits]) => ({
    key,
    label: labelOr('held.category', key),
    waits: [...new Set(waits)].map((w) => labelOr('held.until', w)),
  }));
}

/** server.py PHASES in order; their display labels are domain's `phase`. */
const PHASES = ['received', 'waiting_observation', 'assembling', 'calling_model', 'streaming', 'synthesizing', 'playing', 'ended'] as const;

/** `/diag/state` turn block; null before the first turn. */
export function fromTurnNow(w: WireDiagTurn): TurnNow | null {
  if (w.trace_id == null || w.turn_id == null) return null;
  const known = PHASES.filter((k) => k in w.phases_ms).map((key) => ({ key, label: i18next.t(`domain:phase.${key}`), ms: w.phases_ms[key] ?? 0 }));
  const other = Object.keys(w.phases_ms)
    .filter((k) => !PHASES.some((p) => p === k))
    .map((key) => ({ key, label: key, ms: w.phases_ms[key] ?? 0 }));
  return {
    id: w.trace_id,
    turn_id: w.turn_id,
    phase: w.phase,
    phases_ms: [...known, ...other],
  };
}

function avatarChild(p?: ProcessState): Health['avatar']['child'] {
  const s = p?.state;
  if (!s || s === 'stopped') return 'stopped';
  if (s === 'running' || s === 'external' || s === 'starting') return s;
  if (s === 'portInUse') return 'port_in_use';
  const backoff = /^backoff\((\d+)\)$/.exec(s);
  if (backoff) return { backoff: Number(backoff[1]) };
  if (s.startsWith('failed(')) return 'failed';
  return 'stopped';
}

/** Link health from the bridge connection, `/character/runtime`, supervisor state and `/diag/state` connections. */
export function composeHealth(
  connection: AgentdConnection,
  runtime: WireRuntimePublic | null,
  supervisor: Partial<Record<SupervisorTarget, ProcessState>> | null,
  diag: { connections: WireDiagConnections } | null,
  fps: number | null = null,
): Health {
  const tts = diag?.connections.tts;
  const voice = tts ? voiceState(tts) : { state: 'off' as const, retryAfterS: null };
  return {
    agentd: {
      up: connection === 'connected',
      started_at: diag ? isoToMs(diag.connections.agentd.started_at) : 0,
    },
    runtime: {
      ready: runtime?.ready ?? false,
      name: runtime ? (runtime.available_backends.find((b) => b.id === runtime.backend)?.title ?? runtime.backend) : '',
      error: runtime?.error ?? null,
    },
    avatar: {
      child: avatarChild(supervisor?.avatar),
      fps,
    },
    voice,
  };
}
