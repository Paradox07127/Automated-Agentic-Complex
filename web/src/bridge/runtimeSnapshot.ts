// app.runtime / app.onRuntime payload.
import type { StartInstalls } from '../../../protocol/ui-bridge/components.mts';
import type { RestartWait, ServiceId, ServiceMode, UpdateOffer } from '../../../protocol/ui-bridge/shell.mts';

type RuntimeProcessName = 'agentd' | 'avatar';

export type RuntimeChildState =
  | 'stopped' | 'starting' | 'running' | 'backoff' | 'port_in_use' | 'failed';

export interface RuntimeProcess {
  state: RuntimeChildState;
  pid: number | null;
  /** Seconds until the next start; only in `backoff`. */
  backoff: number | null;
  /** Only in `failed`. */
  reason: string | null;
  /** In `backoff` and `failed`: the cause's protocol/errors code and its text; null when none was named. */
  code: string | null;
  detail: string | null;
}

/** The process the shell runs for a `local` service. */
interface RuntimeServiceState {
  kind: RuntimeChildState;
  /** Only in `backoff`. */
  seconds?: number;
  /** Only in `failed`. */
  reason?: string;
}

export interface RuntimeService {
  mode: ServiceMode;
  /** null in other modes. */
  state: RuntimeServiceState | null;
  pid: number | null;
  /** The last failure's text. */
  detail: string | null;
  /** Under `url`: whether its port took a connection at the last check; null before one and in other modes. */
  reachable: boolean | null;
}

/** The shell's `/feed` connection to agentd; `unauthorized`: agentd refused the token. */
export type AgentdConnection = 'offline' | 'connected' | 'unauthorized';

/** Ids only; names come from `character.list`. */
export interface RuntimeSnapshot {
  /** Why the app started without config.json: nothing of it runs. */
  config_error: string | null;
  /** Why config.json, which loaded at the start, no longer does: all runs on as it was. */
  config_broke: string | null;
  agentd_connection: AgentdConnection;
  /** `helper`: the platform helper; null where the shell has none. */
  processes: Record<RuntimeProcessName, RuntimeProcess> & { helper: RuntimeProcess | null };
  character: {
    current: string | null;
    shown: string | null;
    switching: boolean;
    /** The current one's, changed once a switch ends; null when her package does not say. */
    gender: 'female' | 'male' | null;
  };
  visibility: { hidden: boolean };
  avatar: {
    /** The one to name while `character.current` is not known yet. */
    character: string | null;
    appearance: string | null;
    scale: number;
    speaking: boolean;
    /** High GPU load: `background` from other programs, `settings` from her own picture settings. */
    gpu_load: 'background' | 'settings' | null;
    /** Her standing line and how far it goes, whole points above the bottom of her screen; null while she stands on none. */
    ground: { at: number; min: number; max: number } | null;
  };
  tts: {
    state: 'unknown' | 'probing' | 'ready' | 'cold' | 'unreachable' | 'off';
    reason: string | null;
    muted: boolean;
  };
  services: Record<ServiceId, RuntimeService>;
  /** The downloads the shell began at the app's start that are under way or failed. */
  installs: StartInstalls;
  /** What the backend starts again for, from the save until it runs: rows by id, and components installed or removed. */
  restarting: string[];
  /** What the restart waits for. */
  restart_waits: RestartWait[];
  update: UpdateOffer | null;
}
