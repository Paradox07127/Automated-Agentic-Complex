// The shell's side of the pages' bridge that the pages and the shell both spell out: agentd's refusal, the platform, the
// system grants, `app.action`'s names, the log lines, the external services and the scope files' limits.
import { asObject } from './values.mts';

/** protocol.ts `AgentdResponse`'s `error` of a non-2xx reply: agentd's `error` string, else `http_<status>`. */
export function agentdError(status: number, body: unknown): { code: string; detail?: string } {
  const o = asObject(body) ?? {};
  const error: { code: string; detail?: string } = { code: typeof o.error === 'string' ? o.error : `http_${status}` };
  if (typeof o.detail === 'string') error.detail = o.detail;
  return error;
}

export type ShellPlatform = 'mac' | 'windows';

/** The element the live preview is drawn in; the page that plays its exit has one too (web/src/shell/pageExit.tsx). */
export const PREVIEW_LAYER = '[data-preview-layer]:not([data-page-exit] *)';

/** The system permissions the shell can report, request and open settings for. */
export const PERMISSION_KINDS = ['accessibility', 'screenRecording', 'microphone', 'automation', 'browserAutomation', 'inputMonitoring', 'notifications'] as const;
export type PermissionKind = typeof PERMISSION_KINDS[number];
/** The grants whose System Settings list takes a dragged app (`permissions.guide`). */
export const DRAG_GRANTS = ['accessibility', 'screenRecording', 'inputMonitoring'] as const satisfies readonly PermissionKind[];
export type DragGrantKind = typeof DRAG_GRANTS[number];

type Frame = { x: number; y: number; width: number; height: number };

/** `grant.onState`: the 拖进系统设置 card's state. */
export interface GrantGuideState {
  /** `wait` for the drop, `granted` shows the success mark, `leave` flies the card back to `from` and fades it. */
  phase: 'wait' | 'granted' | 'leave';
  kind: DragGrantKind;
  /** True where the list adds the app dropped on it; false (macOS 27.3 on) the app is chosen under the list's +. */
  drop: boolean;
  /** The name and a data URL of the icon of the app the system lists for the grants. */
  app: string;
  icon: string;
  /** System Settings' window in the page. */
  anchor: Frame;
  /** The button the card flew from, in the page; null when it is on another display. */
  from: Frame | null;
  /** False while another window is in front of System Settings. */
  shown: boolean;
}

/** `app.action`'s names. */
export const APP_ACTIONS = ['reveal_logs', 'copy_diagnostics', 'open_onboarding', 'open_data_folder',
  'open_config', 'quit', 'check_updates', 'download_update', 'install_update'] as const;
export type AppActionName = typeof APP_ACTIONS[number];

/** The new version 关于 offers; `fraction` of it is downloaded, and `ready` installs at the next start. `bytes`: what
 *  the download comes to; null for one made of deltas, whose share is not of bytes. */
export interface UpdateOffer { version: string; state: 'found' | 'downloading' | 'ready'; fraction: number; bytes: number | null }

/** agentd's `GET /running`: what a restart of it would cut off; `service`: it did not answer in time. */
export type RestartWait = 'reply' | 'live' | 'task' | 'coding' | 'dailies' | 'service';

/** The id of the 信箱 entry that tells of a new version; it opens 关于. */
export const UPDATE_MESSAGE = 'app-update';

export type LogSourceId = 'agentd' | 'companion' | 'avatar' | 'helper' | 'services' | 'voiceBreeze' | 'voice' | 'voiceText' | 'ui';
export type LogLevel = 'err' | 'warn' | 'info' | 'dbg';

/** A line of a log file 诊断's 日志 tab reads. */
export interface LogLine {
  source: LogSourceId;
  /** Byte offset of the line in its file; with `source`, the line's identity. */
  off: number;
  /** Epoch ms; a line without its own time carries the one before it, else the read's `fallback` (null when none came before). */
  at: number | null;
  level: LogLevel;
  text: string;
  /** Continuation lines: a traceback, a JSON block, a stack. */
  more: string[];
  /** The `turn_id=` or `trace_id=` the line names. */
  turn: string | null;
}

/** The external services config.json's `services` connects: `tts_api` the GPT-SoVITS 接口,
 *  `tts_openai` the OpenAI 兼容接口, `tts_breeze` the Breeze 服务; each keeps its own address and token. */
export const SERVICE_IDS = ['tts_api', 'tts_openai', 'tts_breeze', 'motion', 'mocap', 'llm'] as const;
export type ServiceId = typeof SERVICE_IDS[number];
/** `off` not used; `url` connected as it is; `local` a command the shell runs here. */
export const SERVICE_MODES = ['off', 'app', 'url', 'local'] as const;
export type ServiceMode = typeof SERVICE_MODES[number];

/** One entry of `services`, as config.json keeps it. */
export interface ServiceRecord {
  mode: ServiceMode;
  /** Under `local` a loopback address with a port. */
  url: string;
  /** argv run on this machine under `local`. */
  command: string[];
  /** `command`'s working directory; empty leaves it unset. */
  cwd: string;
}

/** The files one agentd scope takes (`POST /agent/scopes`). */
export const MAX_SCOPE_FILES = 16;
/** The largest image a scope takes. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** The image types among the scope files' types. */
export const IMAGE_FILE_TYPES = ['png', 'jpg', 'jpeg', 'gif', 'webp'];

/** How long a restarted process may take to run again before the pages say it did not: a slow computer needs a minute. */
export const RESTART_WAIT_MS = 90_000;
