// Bridge contract between the web UI and the shell.
// Single source of truth for bridge types; the web layer degrades by capability bits, never by platform name (`platform` only words text).
import type { WatchWindow } from '../../../protocol/ui-bridge/desktop.mts';
import type { Surface } from '../../../protocol/ui-bridge/ops.mts';
import type { AppActionName, DragGrantKind, PermissionKind, ServiceId, ShellPlatform } from '../../../protocol/ui-bridge/shell.mts';
import type { FileAdopt } from './adopt';
import type { AppInfo, SentReport } from './appInfo';
import type { AvatarOps } from './avatar';
import type { CardsOps } from './cards';
import type { CharacterOps, MocapOps, MotionOps } from './character';
import type { ComponentsOps } from './components';
import type { AnnotateOps, DesktopOps, DesktopWindowOps, GlassRect, Region } from './desktop';
import type { LogsOps } from './logs';
import type { DancesOps, MmdOps } from './mmd';
import type { ServicesOps } from './services';
import type { SettingsOps } from './settings';
import type { StackPayload } from './stackCards';
import type { CameraOps, DanceOps, DownloadsOps, GrantOps, PhotoOps, VisitorOps, WaterOps } from './overlays';
import type { RuntimeSnapshot } from './runtimeSnapshot';

export type { AppInfo, SentReport };
export type * from './avatar';
export type * from './avatarDetails';
export type * from './mmd';
export type * from './cards';
export type * from './character';
export type * from './components';
export type * from './desktop';
export type * from './modSettings';
export type * from './motionChain';
export type * from './motionOverrides';
export type * from './overlays';
export type * from './runtimeSnapshot';
export type * from './services';
export type * from './settings';
export type * from './stackCards';

export type { Surface };

export type Unsubscribe = () => void;

/** Reported by each platform shell; the UI hides or degrades features whose bit is false. */
export interface Capabilities {
  /** One open panel takes files and folders together (`mmd.scan`); without it the page asks for files or a folder first. */
  filesOrFolderPicker: boolean;
  avatar: boolean;
  /** This launch exposes the computer control host's activity and stop button. */
  computerUse: boolean;
  /** This launch manages the Windows desktop shortcut icon (false on macOS, portable builds and `--config` launches). */
  desktopShortcut: boolean;
}

export type PermissionState = 'granted' | 'denied' | 'notDetermined' | 'unsupported';

/** System settings panes the UI can open: every permission plus login items. */
type SystemSettingsPane = PermissionKind | 'loginItems';

interface ComputerUseOps {
  state(): Promise<ComputerUseState>;
  stop(): Promise<void>;
  onState(cb: (s: ComputerUseState) => void): Unsubscribe;
}

/** The page tours the user finished or skipped, by tour id; config.json's `guide_seen`. */
interface GuideState {
  seen: string[];
}

export interface GuideOps {
  state(): Promise<GuideState>;
  /** Adds the tour to `seen`. */
  mark(id: string): Promise<GuideState>;
}

/** 1 角色, 2 对话, 3 声音, 4 完成. */
export type OnboardingStep = 1 | 2 | 3 | 4;

interface OnboardingOps {
  /** Marks onboarding_done and closes the guide; `completed` (完成, not 跳过首次设置) opens 主页 and has her greet. Rejects when
   *  config.json cannot be written. */
  finish(completed: boolean): Promise<null>;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/** The only header a page may send: agentd answers a repeat of a key (at most 128 printable ASCII) with its first
 *  reply, and another body under it with 409; only POST `/say`, `/work`, `/work/:work_id/send`,
 *  `/timed`, `/sessions` and `/agent/scopes` read it. */
export interface AgentdHeaders { 'Idempotency-Key': string }
/** `detail` under the shell's `failed`: a finished sentence in the display language; under any other code: the raw cause. */
export interface BridgeError { code: string; detail?: string }

/**
 * Three outcomes reach a page:
 * - agentd answered non-2xx: `body` is agentd's whole error JSON; `error.code` = `body.error` when it is a string,
 *   else `http_<status>`; `error.detail` = `body.detail`.
 * - the bridge did not send the request: status 0, `body` null, `error.code` one of `BRIDGE_REFUSED` (agentd.ts); or `offline`, the only
 *   code meaning agentd is unreachable.
 * - an op-level failure never resolves: the promise rejects with a `BridgeError` (forbidden_frame, op_not_allowed …).
 */
export interface AgentdResponse<T> {
  status: number;
  body: T | null;
  error?: BridgeError;
}

export interface StreamEvent {
  event: string;
  id: string | null;
  data: string;
}

export type SupervisorTarget = 'agentd' | 'avatar';

/** One reading of the shell's process sampler; `at` in ms since the epoch, CPU as a share of all cores, the values null when unread. */
export interface ProcessReading {
  at: number;
  cpuPercent: number | null;
  memoryMB: number | null;
}

/** The app's processes `supervisor.usage` names: the shell with its pages, agentd, the renderer, the services' processes, and agentd's voice engine with its text sidecar. */
export type UsagePartId = 'shell' | SupervisorTarget | ServiceId | 'voice' | 'voiceText';

/**
 * One `supervisor.usage` reading. CPU times are totals since boot, all cores summed, so the load is the change between two
 * readings; `atNs` is a monotonic clock. GPU shares are since the helper's previous reading. A GPU memory field is null
 * where the system has no such count (an integrated GPU's, a process's on macOS, whose memory then holds it).
 */
export interface SystemUsage {
  atNs: number;
  cpuBusyNs: number;
  cpuTotalNs: number;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  gpu: { appPercent: number | null; busyPercent: number | null; memoryTotalBytes: number | null; memoryUsedBytes: number | null } | null;
  /** One row per readable process, grouped by its nearest supervised ancestor. */
  parts: { id: UsagePartId; pid: number; rootPid: number; parentPid: number; name: string; cpuPercent: number | null; memoryBytes: number; gpuPercent: number | null; gpuMemoryBytes: number | null }[];
}

/** `app.look()`: she was asked about the window `title`; her answer comes as any line of hers. */
interface LookReply {
  line_id: string;
  title: string;
}

export interface LookWindow {
  window_id: number;
  pid: number;
  app: string | null;
  bundle_id: string | null;
  title: string | null;
}

/** One-time opaque handle; never a path string. */
export interface PickedHandle {
  readonly handle: string;
  readonly displayName: string;
  /** A picked file's bytes; null when the shell could not read it. A picked folder has none. */
  readonly size?: number | null;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type ComputerUseScope = 'observation' | 'text' | 'image' | 'control';

export interface ComputerUseState {
  granted: ComputerUseScope[];
  active: boolean;
}

export type AnchorState = 'settled' | 'moving' | 'glide' | 'frozen' | 'dragging' | 'docked';

export interface PointerState {
  x: number;
  y: number;
  inside: boolean;
}

export interface AgenticComplexBridge {
  readonly surface: Surface;
  readonly platform: ShellPlatform;
  readonly capabilities: Readonly<Capabilities>;
  /** Calls `cb` at once with the display language, then on every change (src/i18n.ts). */
  onLanguage(cb: (language: 'zh-Hans' | 'en' | 'ja') => void): void;
  app: {
    info(): Promise<AppInfo>;
    action(name: AppActionName): Promise<void>;
    /** 屏幕识读; rejects `blocked` (detail: why nothing was read), `failed` or `offline`. */
    look(): Promise<LookReply>;
    /** The window 屏幕识读 reads now, as agentd's `look_window`: the one in front, or the nearest behind a window of the app's.
     *  Rejects as `look`. */
    lookTarget(): Promise<LookWindow>;
    /** The windows 一起看 can be of, front to back; rejects `failed` when they could not be read. */
    watchWindows(): Promise<WatchWindow[]>;
    /** 打开就地输入: the native quick input panel. */
    openQuickInput(): Promise<void>;
    /** Whether this build can report errors, whether the user is still to be told of it, and the reports sent in the last 30 days, newest first. */
    errorReports(): Promise<{ available: boolean; due: boolean; sent: SentReport[] }>;
    /** The user has been told. */
    errorReportsTold(): Promise<void>;
    runtime(): Promise<RuntimeSnapshot>;
    /** Pushes the current snapshot at once, then each changed one. */
    onRuntime(cb: (s: RuntimeSnapshot) => void): Unsubscribe;
  };
  agentd: {
    request<T>(method: HttpMethod, path: string, body?: unknown, headers?: AgentdHeaders): Promise<AgentdResponse<T>>;
  };
  feed: {
    subscribe(onEvent: (e: StreamEvent) => void, onReload: () => void): Unsubscribe;
  };
  diag: {
    subscribe(onEvent: (e: StreamEvent) => void, onReload: () => void): Unsubscribe;
  };
  supervisor: {
    /** The readings `usage` left, at least 10 s apart, oldest first, of the last 30 minutes. */
    state(): Promise<Partial<Record<Exclude<UsagePartId, 'shell'>, ProcessReading[]>>>;
    /** Resolves once the process runs again; rejects when it does not start, or not within `RESTART_WAIT_MS`. */
    restart(target: SupervisorTarget): Promise<void>;
    /** The machine's CPU, memory and GPU now, and the app's processes' share; main surface only, rejects without the helper. */
    usage(): Promise<SystemUsage>;
  };
  settings: SettingsOps;
  permissions: {
    /** Only the kinds the platform has a grant for. */
    status(): Promise<Partial<Record<PermissionKind, PermissionState>>>;
    /** Triggers the system prompt for a permission that was never asked. */
    request(kind: PermissionKind): Promise<PermissionState>;
    /** Opens the system settings pane. */
    openSettings(pane: SystemSettingsPane): Promise<void>;
    /** macOS: opens the pane and a card under System Settings' window with the app to drag into its list, flying in from
     *  `from` (the button, in screen points); resolves with the grant's state when the card leaves. */
    guide(kind: DragGrantKind, from: { x: number; y: number; width: number; height: number }): Promise<PermissionState>;
  };
  /** Available only on the onboarding surface. */
  onboarding: OnboardingOps;
  /** The page tours the user has seen; only the main surface. */
  guide: GuideOps;
  avatar: AvatarOps;
  character: CharacterOps;
  /** 生成试播: the motion model agentd connects to. */
  motion: MotionOps;
  /** 视频动捕: external mocap service connected through agentd. */
  mocap: MocapOps;
  mmd: MmdOps;
  dances: DancesOps;
  files: FileAdopt & {
    /** voice_model: a Breeze .gguf for POST /voice/models/import;
     *  plugin_package: an .acplugin or .zip for POST /plugins/install, or a folder too with `capabilities.filesOrFolderPicker`. */
    pickFile(o: { purpose: 'runtime_executable' | 'scope_file' | 'mocap_video' | 'voice_model' | 'plugin_package' | 'maa_program' }): Promise<PickedHandle | null>;
    /** plugin_folder: a plug-in folder for POST /plugins/install. */
    pickFolder(o: { purpose: 'scope_root' | 'scope_output' | 'session_cwd' | 'voice_base' | 'plugin_folder' | 'dailies_folder' }): Promise<PickedHandle | null>;
    /** `with_text=1` on a trace turn asks natively first; false when declined or the save panel was cancelled. */
    saveAgentdExport(o: {
      path: '/memory/export' | `/memory/export?owner=${string}` | `/trace/turns/${string}`;
      suggestedName: string;
    }): Promise<boolean>;
  };
  open: {
    url(u: string): Promise<void>;
    /** `shown`: a file that is no document, or that nothing opens, was shown in its folder instead. */
    artifact(path: string): Promise<'opened' | 'shown'>;
    revealInFinder(path: string): Promise<void>;
    /** Resolves to a notice when the app came forward without selecting the session, else null/void. */
    jumpToSession(id: string): Promise<string | null | void>;
    /** Runs a shell command in a new terminal window. */
    runInTerminal(command: string): Promise<void>;
  };
  clipboard: {
    writeText(t: string): Promise<void>;
  };
  computerUse: ComputerUseOps;
  logs: LogsOps;
  services: ServicesOps;
  components: ComponentsOps;
  /** The 调整全身 / 调整半身 and 拍照 overlay pages' own. */
  camera: CameraOps;
  photo: PhotoOps;
  water: WaterOps;
  dance: DanceOps;
  downloads: DownloadsOps;
  visitor: VisitorOps;
  /** Her annotations' overlay page. */
  annotate: AnnotateOps;
  grant: GrantOps;
  /** 桌面打牌's page. */
  cards: CardsOps;
  window: DesktopWindowOps & {
    /** `glass`: the page's card rects for native glass; a report without it removes the glass. */
    setInteractiveRegions(r: Region[], glass?: GlassRect[]): void;
    /** `id`: the console or wheel, as its command named it. */
    close(id?: number): void;
    openMain(route: string): void;
    onRoute(cb: (route: string) => void): Unsubscribe;
    onVisibility(cb: (visible: boolean) => void): Unsubscribe;
    /** Hover for non-key panels. */
    onPointer(cb: (p: PointerState) => void): Unsubscribe;
  };
  stack: {
    /** Pushes the shell's own cards on subscribe and after every change; `onError` when the source is unreachable.
     *  `watchStack` (stackWatch.ts) merges agentd's in. */
    onCards(cb: (p: StackPayload) => void, onError?: (e: BridgeError) => void): Unsubscribe;
    /** 下载 or 重试 on the voice hint's recognition model ask or failed download; agentd's cards are decided at agentd. */
    decide(id: string): Promise<void>;
    /** Puts away one of the shell's own cards. */
    collapse(id: string): Promise<void>;
  };
  desktop: DesktopOps;
}
