// `services.*` types: the external services config.json's `services` connects (app/electron/src/common/config.ts
// `ServiceRecord`), re-exported by protocol.ts.
import type { ServiceId, ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

export type { ServiceId, ServiceMode, ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';



export type ServicesSaveResult =
  | { ok: true; /** The TTS address moved to another scheme, host or port, or off: the old service's token is gone. */ ttsTokenCleared?: true }
  | { ok: false; error: 'unknown_service' | 'config_unreadable' | 'declined' }
  | { ok: false; error: 'invalid_record'; field: string; message: string }
  | { ok: false; error: 'token_not_cleared' | 'write_failed'; message: string };

/** `line`: the remote start script's first line, null without one. */
export type ServiceActionResult =
  | { ok: true; line: string | null }
  | { ok: false; error: 'not_supervised' | 'unknown_service' | 'plugin_off' | 'ensure_failed' | 'stop_failed'; line: string | null };

/** Main surface only. */
export interface ServicesOps {
  read(): Promise<Record<ServiceId, ServiceRecord>>;
  /** Writes the record whole and restarts the service and the backend. */
  save(id: ServiceId, record: ServiceRecord): Promise<ServicesSaveResult>;
  start(id: ServiceId): Promise<ServiceActionResult>;
  stop(id: ServiceId): Promise<ServiceActionResult>;
  restart(id: ServiceId): Promise<ServiceActionResult>;
}
