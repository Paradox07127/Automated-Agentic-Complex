// Bridge contract between the web UI and the shell.
// Single source of truth for bridge types; the web layer degrades by capability bits, never by platform name (`platform` only words text).
import type { AppActionName, DragGrantKind, PermissionKind, ServiceId, ShellPlatform } from '../../../protocol/ui-bridge/shell.mts';
import type { FileAdopt } from './adopt';
import type { AppInfo } from './appInfo';
import type { AvatarOps } from './avatar';
import type { CameraOps } from './camera';
import type { CardsOps } from './cards';
import type { CharacterOps, MocapOps, MotionOps, VoiceOps } from './character';
import type { ComponentsOps } from './components';
import type { ComputerUseOps } from './computerUse';
import type { AnnotateOps, DesktopOps, DesktopWindowOps, GlassRect, Region } from './desktop';
import type { GuideOps } from './guide';
import type { LogsOps } from './logs';
import type { MmdOps } from './mmd';
import type { OnboardingOps } from './onboarding';
import type { PermissionState, SystemSettingsPane } from './permissions';
import type { PhotoOps } from './photo';
import type { GrantOps } from './grant';
import type { ResizeOps } from './resize';
import type { ServicesOps } from './services';
import type { SettingsOps } from './settings';
import type { StackPayload } from './stackCards';
import type { RuntimeSnapshot } from './runtimeSnapshot';

export type { AppInfo };
export type * from './avatar';
export type * from './avatarDetails';
export type * from './mmd';
export type * from './camera';
export type * from './cards';
export type * from './character';
export type * from './components';
export type * from './computerUse';
export type * from './desktop';
export type * from './grant';
export type * from './guide';
export type * from './modSettings';
export type * from './motionChain';
export type * from './motionOverrides';
export type * from './onboarding';
export type * from './permissions';
export type * from './runtimeSnapshot';
export type * from './services';
export type * from './settings';
export type * from './stackCards';

export type Surface = 'main' | 'stack' | 'onboarding';

export type Unsubscribe = () => void;

/** Reported by each platform shell; the UI hides or degrades features whose bit is false. */
export interface Capabilities {
  hotkeys: boolean;
  revealInFinder: boolean;
  /** `permissions.openSettings` can open the system settings pane. */
  systemSettings: boolean;
  /** `open.runInTerminal` can start a command in a terminal window. */
  runInTerminal: boolean;
  nativeFilePicker: boolean;
  /** One open panel takes files and folders together (`mmd.scan`); without it the page asks for files or a folder first. */
  filesOrFolderPicker: boolean;
  avatar: boolean;
  /** The avatar lists C3 `action_loop`: `avatar.playAction` takes `{ loop: true }`, `avatar.stopAction` ends it. */
  actionLoop: boolean;
  /** The platform helper's `hello.ops` has the feature's ops (app/electron/src/common/bridge.ts `HELPER_BIT_OPS`), or no list is known. */
  helperPushToTalk: boolean;
  helperSoundOutputs: boolean;
  helperWindowText: boolean;
  helperTypedText: boolean;
  helperActionTimeline: boolean;
  helperSelectedText: boolean;
  /** This launch manages the Windows desktop shortcut icon (false on macOS, portable builds and `--config` launches). */
  desktopShortcut: boolean;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/** The only header a page may send: agentd answers a repeat of a key with its first reply (at most 128 printable ASCII). */
export interface AgentdHeaders { 'Idempotency-Key': string }
export interface BridgeError { code: string; detail?: string }

/**
 * Three outcomes reach a page:
 * - agentd answered non-2xx: `body` is agentd's whole error JSON; `error.code` = `body.error` when it is a string,
 *   else `http_<status>`; `error.detail` = `body.detail`.
 * - the bridge did not send the request: status 0, `body` null, `error.code` one of invalid_method, invalid_path,
 *   unclassified_route, route_class, surface_not_allowed, invalid_body, invalid_headers, handle_required, declined; or `offline`,
 *   the only code meaning agentd is unreachable.
 * - an op-level failure never resolves: the promise rejects with a `BridgeError` (forbidden_frame, op_not_allowed …).
 */
export interface AgentdResponse<T> {
  status: number;
  body: T | null;
  error?: BridgeError;
}

export type AgentdConnection = 'offline' | 'connected' | 'unauthorized';

export interface StreamEvent {
  event: string;
  id: string | null;
  data: string;
}

export type SupervisorTarget = 'agentd' | 'avatar';

/** As app/electron/src/main/ops/supervisor.ts `slotText` writes it; app/electron/test/agentd-state.test.ts reads this line. */
export type ProcessStateText = 'stopped' | 'starting' | 'running' | 'portInUse' | 'external' | `backoff(${number})` | `failed(${string})`;

export interface ProcessState {
  state: ProcessStateText;
  pid: number | null;
  /** Seconds before the restart while `state` is `backoff(N)`, else null. */
  backoff?: number | null;
  /** While backing off or failed: the cause's protocol/errors code and its text; null when none was named. */
  code?: string | null;
  detail?: string | null;
  /** Share of all cores since the previous read, in percent; null on the first read or when unreadable. */
  cpuPercent?: number | null;
  /** Physical memory footprint in MB; null while not running or unreadable. */
  memoryMB?: number | null;
  /** The shell's on-demand readings at least 10 s apart, oldest first, at most the last 30 minutes. */
  history?: ProcessReading[];
}

/** One reading of the shell's process sampler; `at` in ms since the epoch, the values null when unread. */
export interface ProcessReading {
  at: number;
  cpuPercent: number | null;
  memoryMB: number | null;
}

/** The app's processes `supervisor.usage` names: the shell with its pages, and supervisor.state's processes. */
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

/** What the user decided on one of the shell's own stack cards: 下载 or 重试 on the voice hint's recognition model ask or
 *  failed download, which the native side downloads. agentd's cards are decided at agentd. */
export type StackDecision = { kind: 'download' };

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
  /** The display language the page starts in (src/i18n.ts); later changes come as `<html lang>`. */
  readonly language: 'zh-Hans' | 'en' | 'ja';
  app: {
    info(): Promise<AppInfo>;
    action(name: AppActionName): Promise<void>;
    /** 屏幕识读; rejects `blocked` (detail: why nothing was read), `failed` or `offline`. */
    look(): Promise<LookReply>;
    /** The window 屏幕识读 reads now, as agentd's `look_window`: the one in front, or the nearest behind a window of the app's.
     *  Rejects as `look`. */
    lookTarget(): Promise<LookWindow>;
    /** 打开就地输入: the native quick input panel. */
    openQuickInput(): Promise<void>;
    runtime(): Promise<RuntimeSnapshot>;
    /** Pushes the current snapshot at once, then each changed one. */
    onRuntime(cb: (s: RuntimeSnapshot) => void): Unsubscribe;
  };
  agentd: {
    request<T>(method: HttpMethod, path: string, body?: unknown, headers?: AgentdHeaders): Promise<AgentdResponse<T>>;
    connection(): Promise<AgentdConnection>;
  };
  feed: {
    subscribe(onEvent: (e: StreamEvent) => void, onReload: () => void): Unsubscribe;
  };
  diag: {
    subscribe(onEvent: (e: StreamEvent) => void, onReload: () => void): Unsubscribe;
  };
  supervisor: {
    /** Also each service that has a state, and agentd's voice engine (`voice`) and its text sidecar (`voiceText`) while running.
     *  `{ history: false }` leaves out each process's `history`. */
    state(options?: { history?: boolean }): Promise<Record<SupervisorTarget, ProcessState> & Partial<Record<ServiceId | 'voice' | 'voiceText', ProcessState>>>;
    restart(target: SupervisorTarget | 'all'): Promise<void>;
    /** The machine's CPU, memory and GPU now, and the app's processes' share; main surface only, rejects without the helper. */
    usage(): Promise<SystemUsage>;
  };
  settings: SettingsOps;
  permissions: {
    /** Only the kinds the platform has a grant for. */
    status(): Promise<Partial<Record<PermissionKind, PermissionState>>>;
    /** Triggers the system prompt for a permission that was never asked. */
    request(kind: PermissionKind): Promise<PermissionState>;
    /** Opens the system settings pane; requires `capabilities.systemSettings`. */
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
  /** 声线包: the voice service's voices, uploaded through agentd. */
  voice: VoiceOps;
  mmd: MmdOps;
  files: FileAdopt & {
    /** voice_model: a Breeze .gguf for POST /voice/models/import; voice_reference: a WAV clip for POST /characters/:id/voice/references;
     *  plugin_package: an .acplugin or .zip for POST /plugins/install, or a folder too with `capabilities.filesOrFolderPicker`. */
    pickFile(o: { purpose: 'runtime_executable' | 'scope_file' | 'mocap_video' | 'voice_model' | 'voice_reference' | 'plugin_package' }): Promise<PickedHandle | null>;
    /** plugin_folder: a plug-in folder for POST /plugins/install. */
    pickFolder(o: { purpose: 'scope_root' | 'scope_output' | 'session_cwd' | 'voice_base' | 'plugin_folder' }): Promise<PickedHandle | null>;
    /** `with_text=1` on a trace turn asks natively first; false when declined or the save panel was cancelled. */
    saveAgentdExport(o: {
      path: '/memory/export' | `/memory/export?owner=${string}` | `/trace/turns/${string}`;
      suggestedName: string;
    }): Promise<boolean>;
  };
  open: {
    url(u: string): Promise<void>;
    artifact(path: string): Promise<void>;
    revealInFinder(path: string): Promise<void>;
    jumpToSession(id: string): Promise<void>;
    /** Runs a shell command in a new terminal window; requires `capabilities.runInTerminal`. */
    runInTerminal(command: string): Promise<void>;
  };
  clipboard: {
    writeText(t: string): Promise<void>;
  };
  computerUse: ComputerUseOps;
  logs: LogsOps;
  services: ServicesOps;
  components: ComponentsOps;
  /** The 调整镜头, 调整大小 and 拍照 overlay pages' own. */
  camera: CameraOps;
  resize: ResizeOps;
  photo: PhotoOps;
  /** Her annotations' overlay page. */
  annotate: AnnotateOps;
  grant: GrantOps;
  /** 桌面打牌's page. */
  cards: CardsOps;
  window: DesktopWindowOps & {
    /** `glass`: the page's card rects for native glass; a report without it removes the glass. */
    setInteractiveRegions(r: Region[], glass?: GlassRect[]): void;
    close(): void;
    openMain(route: string): void;
    onRoute(cb: (route: string) => void): Unsubscribe;
    onVisibility(cb: (visible: boolean) => void): Unsubscribe;
    /** Hover for non-key panels. */
    onPointer(cb: (p: PointerState) => void): Unsubscribe;
  };
  stack: {
    /** Pushes the shell's own cards on subscribe and after every change; `onError` when the source is unreachable.
     *  `watchStack` (stackCards.ts) merges agentd's in. */
    onCards(cb: (p: StackPayload) => void, onError?: (e: BridgeError) => void): Unsubscribe;
    decide(id: string, decision: StackDecision): Promise<void>;
    /** One of the shell's own cards: a notice or voice hint moves to history, the computer use card folds. */
    collapse(id: string): Promise<void>;
  };
  desktop: DesktopOps;
}
