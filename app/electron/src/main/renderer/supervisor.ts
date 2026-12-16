// Starts the avatar renderer, follows its startup-status file (watchStartup),
// restarts it after a crash with the backoff, fails without a restart on exit 78 or 69, and stops it on quit (C3 quit
// first, SIGTERM only without a handshaken link, SIGKILL after 4 s).
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { localScenes } from './scenes.ts';
import { activeStudio, selectedStudio, type StudioScene } from './studio.ts';
import { i18n } from '../../common/i18n.ts';
import { Backoff, type ChildState, failedState, failureReason, launchFailure, restartDelay, sameState, stateText } from '../../common/agentd.ts';
import { detailOf, type Failure, failureOf } from '../../common/c3.ts';
import { rendererExit, rendererPreflight } from '../../common/components.ts';
import type { Config, ShellPlatform } from '../../common/config.ts';
import { modArgument, storedModSettings } from '../../common/looks.ts';
import { savedAppearance, savedHiddenLayers } from '../../common/placement.ts';
import { current, settingValues } from '../../common/settings.ts';
import { errorLineFailure, running, spawnWithLog, stopChild } from '../child.ts';
import { appendLog, logPath, recordError } from '../log.ts';
import { bundledRenderer, rendererExcludesCapture } from '../platform/index.ts';

/** Seconds. */
export const RENDERER_TIMING = { startup: 180, poll: 0.2, stop: 4 } as const;

export type LoadingStage = 'starting' | 'loading_character' | 'loading_animations' | 'preparing_graphics' | 'connecting' | 'ready' | 'failed';

/** What the loading panel shows; `code` and `detail` the failure's, where known. */
export type Loading =
  | { kind: 'hidden' }
  | { kind: 'loading'; character: string; stage: LoadingStage }
  | ({ kind: 'recovering'; character: string; seconds: number } & Partial<Failure>)
  | ({ kind: 'failed'; message: string } & Partial<Failure>);

/** Null when the file is missing, over 4096 bytes, not the schema or another pid's; `code` and `detail` the failure's
 *  (protocol/errors/README.md) when the file has them. */
export function readStartupStatus(path: string, pid: number): ({ character: string; stage: LoadingStage } & Partial<Failure>) | null {
  let text: string;
  try {
    const data = readFileSync(path);
    if (data.length > 4096) return null;
    text = data.toString('utf8');
  } catch {
    return null;
  }
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    const stages = ['starting', 'loading_character', 'loading_animations', 'preparing_graphics', 'connecting', 'ready', 'failed'];
    if (v.schema !== 'endfield-startup/v1' || v.pid !== pid || typeof v.character !== 'string' || !stages.includes(v.stage as string)) return null;
    const failure = failureOf({ reason: v.code, detail: v.detail });
    return { character: v.character, stage: v.stage as LoadingStage, ...failure };
  } catch {
    return null;
  }
}

/** config.json's settings as settings.ts `current` reads them: each value its row does not take is the row's default. */
const settingReaders = (s: Record<string, unknown>) => {
  const values = current(settingValues(s), null).values;
  return { flag: (key: string) => values[key] as boolean, option: (key: string) => String(values[key]) };
};

/** The settings that decide how she is drawn, which the character page's preview takes as its `load.render_args` too. */
export function lookArguments(s: Record<string, unknown>): string[] {
  const { flag, option } = settingReaders(s);
  const aa = option('render_aa');
  return [
    '--agentic-complex-ssaa', aa === 'ssaa' ? '2' : '1',
    '--agentic-complex-temporal-aa', aa === 'taa' ? '1' : '0',
    '--agentic-complex-shadow-resolution', option('render_shadow'),
    '--agentic-complex-model-detail', option('render_model_detail'),
    '--agentic-complex-texture-limit', option('render_texture_limit'),
    '--agentic-complex-self-shadow', flag('render_self_shadow') ? '1' : '0',
    '--agentic-complex-extra-lights', flag('render_extra_lights') ? '1' : '0',
    '--agentic-complex-bloom', flag('render_bloom') ? '1' : '0',
    '--agentic-complex-character-particles', flag('render_particles') ? '1' : '0',
    '--agentic-complex-spatial-aa', aa === 'off' ? '0' : '1',
    '--agentic-complex-texture-anisotropy', option('render_texture_filter'),
    '--agentic-complex-outline', option('render_outline'),
    '--agentic-complex-light-yaw', option('render_light_yaw'),
    '--agentic-complex-light-pitch', option('render_light_pitch'),
    '--agentic-complex-light-strength', option('render_light_strength'),
    '--agentic-complex-secondary-motion', flag('render_secondary_motion') ? '1' : '0',
    '--agentic-complex-imported-physics', flag('render_imported_physics') ? '1' : '0',
    '--agentic-complex-cloth-lightness', option('render_cloth_lightness'),
    '--agentic-complex-ground-shadow', option('render_ground_shadow'),
    '--agentic-complex-dof', option('render_dof'),
    '--agentic-complex-render-scale', String(Math.round(Number(option('render_scale')) * 100)),
  ];
}

/** From config.json's settings: lookArguments, then what only the desktop window takes (its frame rate, where her camera
 *  looks and she faces, speech, captures). */
export function renderArguments(s: Record<string, unknown>, captureDir: string): string[] {
  // The camera angles to the nearest 0.5 before their rows' range check.
  const half = (v: unknown) => (typeof v === 'number' ? Math.round(v * 2) / 2 : v);
  const { flag, option } = settingReaders({ ...s, render_camera_yaw: half(s.render_camera_yaw),
    render_camera_pitch: half(s.render_camera_pitch), bust_camera_yaw: half(s.bust_camera_yaw), bust_camera_pitch: half(s.bust_camera_pitch) });
  // 半身 has its own camera: a distance and a field of view in place of 全身's zoom.
  const bust = option('framing') === 'bust', camera = (key: string) => option(bust ? `bust_camera_${key}` : `render_camera_${key}`);
  return [
    ...lookArguments(s),
    '--agentic-complex-render-fps', option('render_fps'),
    '--agentic-complex-sharpen', option('render_sharpen'),
    '--agentic-complex-camera-yaw', camera('yaw'),
    '--agentic-complex-camera-pitch', camera('pitch'),
    '--agentic-complex-facing-mode', option('render_facing_mode'),
    '--agentic-complex-speech-expressions', flag('speech_expressions') ? 'on' : 'off',
    ...(bust ? [] : ['--agentic-complex-camera-zoom', camera('zoom')]),
    '--agentic-complex-camera-sway', flag('render_camera_sway') ? '1' : '0',
    '--agentic-complex-camera-track', option('render_camera_track'),
    '--agentic-complex-capture-dir', captureDir,
    ...(bust ? ['--agentic-complex-camera-framing', 'bust', '--agentic-complex-camera-distance', camera('distance'),
      '--agentic-complex-camera-fov', camera('fov')] : []),
  ];
}

export interface LaunchInput {
  studio?: StudioScene;
  config: Config;
  /** config.json as read. */
  settings: Record<string, unknown>;
  /** `<support>/state.json` as read; `{}` when there is none. */
  state: Record<string, unknown>;
  character: string;
  parentPid: number;
  startupPath: string;
  /** null without a host link. */
  socketPath: string | null;
  captureDir: string;
  /** `--agentic-complex-placement`'s value for a fullscreen launch; null or absent without a remembered placement. */
  placement?: string | null;
  /** Absent is macOS. */
  platform?: ShellPlatform;
  /** The preview addon's `rendezvous()`; absent without the addon or its rendezvous. */
  previewRendezvous?: string;
}

/** A local 3D scene uses the native stage path, never a backdrop layer. */
export function sceneArguments(s: Record<string, unknown>, supportDir: string, character?: string,
  studio = selectedStudio(s, supportDir, character)): string[] {
  if (s.scene_mode === 'stage') return ['--agentic-complex-scene-stage', 'charinfo'];
  if (s.scene_mode !== 'box') return [];
  if (studio && studio.value === activeStudio(s)) return ['--agentic-complex-scene-stage', studio.id];
  const scene = localScenes(supportDir, typeof s.scene_id === 'string' ? s.scene_id : '', character)[0];
  if (!scene) return [];
  if (scene.stage) return ['--agentic-complex-scene-stage', scene.value];
  return ['--agentic-complex-scene-pack', scene.file, ...(s.scene_parallax === false ? ['--agentic-complex-scene-parallax', '0'] : [])];
}

// Resolve a stage only from the application's local scene list. Do not carry a stage over
// to the normal desktop, a windowed renderer or a later launch of the built-in showcase.
export function rendererEnvironment(args: string[], supportDir: string, env: NodeJS.ProcessEnv = process.env,
  studio?: StudioScene): NodeJS.ProcessEnv {
  const { AAC_STAGE_ROOT: _old, AAC_ROOM_PACKAGE: _room, ...clean } = env;
  const at = args.indexOf('--agentic-complex-scene-stage');
  const selected = at < 0 ? undefined : args[at + 1];
  if (selected && selected !== 'charinfo') {
    // A local pack may have the same slug. Use the project chosen for this launch only.
    if (studio) {
      if (selected !== studio.id) return clean;
      return studio.room ? { ...clean, AAC_ROOM_PACKAGE: studio.room } : { ...clean, AAC_STAGE_ROOT: studio.geometry };
    }
    const scene = localScenes(supportDir, selected)[0];
    if (scene?.stage) clean.AAC_STAGE_ROOT = join(dirname(scene.file), 'geometry');
  }
  return clean;
}

/** The renderer's launch arguments. */
export function rendererArguments(o: LaunchInput): string[] {
  const { config, settings, state, character, platform = 'mac' } = o;
  const args = ['--agentic-complex-window-level', 'status', '--agentic-complex-parent-pid', String(o.parentPid),
    '--agentic-complex-agentd', `${config.agentdStateDir}/events-runtime.json`,
    '--agentic-complex-character', character, '--agentic-complex-startup-status', o.startupPath];
  const appearance = savedAppearance(state, character);
  if (appearance !== null) args.push('--agentic-complex-appearance', appearance);
  const hidden = savedHiddenLayers(state, character);
  if (hidden !== null && hidden.length > 0) {
    args.push('--agentic-complex-hidden-layers', hidden.join(','));
  }
  const mods = modArgument(storedModSettings(settings, character));
  if (mods !== null) args.push('--agentic-complex-mod-settings', mods);
  // She starts on the character's last screen.
  if (o.placement) args.push('--agentic-complex-placement', o.placement);
  if (settings.battery_low_fps === false) args.push('--agentic-complex-battery-low-fps', '0');
  args.push(...renderArguments(settings, o.captureDir));
  args.push(...sceneArguments(settings, config.supportDir, character, o.studio));
  // The renderer excludes itself from capture only when passed 1; unsaved is on, as the settings page shows it.
  if (rendererExcludesCapture(platform)) args.push('--agentic-complex-hide-on-screen-capture', settings.hide_on_screen_capture !== false ? '1' : '0');
  args.push(...(config.characters.find((c) => c.id === character)?.avatarArgs ?? []));
  if (o.socketPath !== null) args.push('--agentic-complex-host-socket', o.socketPath);
  if (o.previewRendezvous !== undefined) args.push('--agentic-complex-preview-rendezvous', o.previewRendezvous);
  return args;
}

/** `<avatar_app>/Contents/MacOS/<CFBundleExecutable>` from an XML Info.plist; null when it names none. */
export function bundleExecutable(avatarApp: string): string | null {
  let plist: string;
  try {
    plist = readFileSync(join(avatarApp, 'Contents/Info.plist'), 'utf8');
  } catch {
    return null;
  }
  const name = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
  return name === undefined ? null : join(avatarApp, 'Contents/MacOS', name);
}

/** The last line of `path` from byte `from` on that starts with `error:`, cut to 300 characters; null without one. A log
 *  emptied by rotation since is read from its start. */
export function lastErrorLine(path: string, from: number): string | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size, chunk = Buffer.alloc(1 << 20), decoder = new StringDecoder('utf8');
    let pos = from <= size ? from : 0, carry = '', found: string | null = null;
    while (pos < size) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
      if (n === 0) break;
      pos += n;
      const lines = (carry + decoder.write(chunk.subarray(0, n))).split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) if (line.startsWith('error:')) found = line;
    }
    if (carry.startsWith('error:')) found = carry;
    return found === null ? null : [...found.replace(/\r$/, '')].slice(0, 300).join('');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** What the supervisor needs of the host link. */
export interface RendererLink {
  readonly listening: boolean;
  /** Why it is not listening; null while it is. */
  readonly startFailure: Failure | null;
  readonly path: string;
  readonly connected: boolean;
  readonly currentCharacter: string | null;
  sendQuit(reason: string): boolean;
  /** The renderer launched as `character` failed (a failed startup status, an exit on its own or its startup deadline). */
  rendererFailed(character: string, failure: Failure): void;
  /** A renderer process was spawned, and it exited. */
  rendererStarted(): void;
  rendererStopped(): void;
}

export interface RendererOptions {
  config: Config;
  /** config.json read again for each restart; throws when it does not load.
   *  Absent restarts with `config`. */
  reload?: () => Config;
  /** config.json and state.json, read at each launch. */
  settings(): Record<string, unknown>;
  state(): Record<string, unknown>;
  /** The character to launch; empty for none. */
  character(): string;
  /** The character's `--agentic-complex-placement` value at launch (AvatarPlacer.launchPlacement); absent for none. */
  placement?(character: string, settings: Record<string, unknown>): string | null;
  /** null runs the renderer without C3. */
  link: RendererLink | null;
  captureDir: string;
  /** Absent is macOS. Windows has no .app bundle to find the executable in. */
  platform?: ShellPlatform;
  /** `LaunchInput.previewRendezvous`, read at each launch. */
  previewRendezvous?(): string | undefined;
  /** Arguments before the renderer's own: the tests run a Node script with `process.execPath` as the executable. */
  prefix?: string[];
  onStatus?: (state: ChildState) => void;
  onLoading?: (loading: Loading) => void;
  /** At each launch: the room package it runs (the scene project's id and the directory), or null without one; null also
   *  when she is hidden, her character is text-only or the renderer fails, once after a room. */
  onRoom?: (room: { id: string; dir: string } | null) => void;
  /** Scales the backoff and the startup poll; tests shorten the backoff with it. */
  timeScale?: number;
  /** Scales the startup deadline alone, for the test that waits it out: a renderer starting slowly under load must not
   *  outlast a deadline the backoff tests shortened. */
  startupTimeScale?: number;
}

const seconds = () => Date.now() / 1000;

/** The `code` and `detail` a state has. */
const causeOf = (s: { code?: string; detail?: string }): Partial<Failure> =>
  ({ ...(s.code !== undefined && { code: s.code }), ...(s.detail !== undefined && { detail: s.detail }) });

export class RendererSupervisor {
  private readonly options: RendererOptions;
  private config: Config;
  private readonly backoff = new Backoff(seconds);
  private readonly scale: number;
  private readonly startupScale: number;
  private current: ChildState;
  private child: ChildProcess | null = null;
  private generation = 0;
  private readonly quitReasons = new Map<number, { reason: string; logged: boolean }>();
  private startedAt = 0;
  private startupPath: string | null = null;
  /** The character the running renderer was launched as, and the failure its startup status reported. */
  private launched = '';
  private startupFailure: Failure | null = null;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private stopping: Promise<void> | undefined;
  /** Counts stop and restart calls; a restart starts the renderer only when no later one came while it was stopping. */
  private requests = 0;
  /** Set by stop: the shell is quitting, and nothing starts the renderer again. */
  private ended = false;
  private enabled = true;
  /** Set by start: start-up has her launch place, so a show, restart or retry may launch her. */
  private launchable = false;
  /** The last onRoom report was a room, not null. */
  private roomShown = false;
  private _loading: Loading = { kind: 'hidden' };

  constructor(options: RendererOptions) {
    this.options = options;
    this.config = options.config;
    this.scale = options.timeScale ?? 1;
    this.startupScale = options.startupTimeScale ?? 1;
    this.current = rendererPreflight(options.config) ?? { kind: 'stopped' };
  }

  get state(): ChildState { return this.current; }
  get loading(): Loading { return this._loading; }
  get pid(): number | undefined { return this.current.kind === 'running' ? this.child?.pid : undefined; }

  /** At launch, beside agentd: the renderer reconnects to agentd by itself. */
  start(): void {
    this.launchable = true;
    this.startAvatar();
  }

  /** agentd came up: launches a renderer that is stopped. */
  startIfStopped(): void {
    if (this.current.kind === 'stopped') this.startAvatar();
  }

  /** Hidden avatars own no renderer process. Wait for the previous child before starting again. */
  setEnabled(enabled: boolean): void {
    if (this.ended || this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.noRoom();
      void this.halt('hidden');
      return;
    }
    this.backoff.reset();
    if (this.stopping) void this.stopping.then(() => this.startAvatar());
    else this.startAvatar();
  }

  /** Stops it and starts it again with a fresh backoff and `reload`'s config; keeps it running when that throws. */
  restart(): Promise<void> {
    let config: Config;
    try {
      config = this.options.reload?.() ?? this.config;
    } catch (e) {
      appendLog(this.config.supportDir, 'companion', `restart avatar: config.json unreadable: ${e instanceof Error ? e.message : String(e)}`);
      return Promise.resolve();
    }
    this.config = config;
    if (!this.enabled) return this.stopping ?? Promise.resolve();
    const stopped = this.halt('restart'), request = this.requests;
    return stopped.then(() => {
      if (request !== this.requests) return;
      this.backoff.reset();
      this.startAvatar();
    });
  }

  /** The shell's quit: C3 quit (SIGTERM without a handshaken link), then SIGKILL after 4 s; resolves once it is stopped.
   *  No start or restart launches it again. */
  stop(): Promise<void> {
    this.ended = true;
    return this.halt('companion_exit');
  }

  private halt(reason: string): Promise<void> {
    this.requests += 1;
    this.stopping ??= this.stopNow(reason).finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  /** SIGKILLs the renderer; its exit then goes through the backoff like any crash. */
  kill(reason: string): void {
    if (!this.child || !running(this.child)) return;
    this.log(`KILL avatar reason=${reason}`);
    this.child.kill('SIGKILL');
  }

  private log(line: string): void {
    appendLog(this.config.supportDir, 'supervisor', line);
  }

  private setLoading(loading: Loading): void {
    this._loading = loading;
    this.options.onLoading?.(loading);
  }

  private setState(state: ChildState): void {
    if (sameState(this.current, state)) return;
    this.current = state;
    this.log(`STATUS avatar=${stateText(state)}`);
    if (state.kind === 'stopped') this.setLoading({ kind: 'hidden' });
    // Only handleCrash puts it in backoff; requested stops go through stopped.
    else if (state.kind === 'backoff') {
      this.setLoading({ kind: 'recovering', character: this.options.character(), seconds: state.seconds, ...causeOf(state) });
    } else if (state.kind === 'failed') this.setLoading({ kind: 'failed', message: state.reason, ...causeOf(state) });
    if (state.kind === 'failed' || state.kind === 'backoff') this.noRoom();
    this.options.onStatus?.(state);
  }

  /** Tells agentd no room is active, unless the last report already said so. */
  private noRoom(): void {
    if (!this.roomShown) return;
    this.roomShown = false;
    this.options.onRoom?.(null);
  }

  private after(secs: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, secs * 1000 * this.scale);
    this.timers.add(timer);
  }

  private clearStartupStatus(): void {
    if (this.startupPath !== null) rmSync(this.startupPath, { force: true });
    this.startupPath = null;
  }

  private startAvatar(): void {
    if (this.ended || !this.launchable || !this.enabled || this.stopping || this.child) return;
    const failure = rendererPreflight(this.config);
    if (failure !== null) return this.setState(failure);
    const character = this.options.character();
    // A text-only character, or none, has nothing to show; stopped hides the loading panel without an error.
    if (character === '' || this.config.characters.find((c) => c.id === character)?.renderEnabled === false) {
      this.noRoom();
      return this.setState({ kind: 'stopped' });
    }
    const link = this.options.link;
    if (link !== null && !link.listening) return this.setState(failedState(link.startFailure ?? { code: 'link_start_failed' }, 'link_start_failed'));
    const { platform = 'mac' } = this.options;
    const { executable, missing } = this.config.avatarExecutable !== null ? { executable: this.config.avatarExecutable, missing: '' }
      : bundledRenderer(() => bundleExecutable(this.config.avatarApp), platform);
    if (executable === null) return this.setState({ kind: 'failed', reason: missing });
    this.clearStartupStatus();
    const run = join(this.config.supportDir, 'run');
    try {
      mkdirSync(run, { recursive: true });
    } catch {
      return this.setState({ kind: 'failed', reason: i18n.t('appMain:renderer.runDirFailed') });
    }
    const startupPath = join(run, `startup-${randomUUID().toUpperCase()}.json`);
    this.startupPath = startupPath;
    this.launched = character;
    this.startupFailure = null;
    this.setLoading({ kind: 'loading', character, stage: 'starting' });
    const settings = this.options.settings();
    const studio = selectedStudio(settings, this.config.supportDir, character);
    // Removing a room or switching to an unsupported character leaves the avatar available.
    // The picker reports the missing choice; no scene files are mounted.
    if (activeStudio(settings) && !studio) this.log(i18n.t('settingsItems:messages.studioMissing'));
    const args = rendererArguments({ config: this.config, studio, settings, state: this.options.state(), character,
      parentPid: process.pid, startupPath, socketPath: link?.path ?? null, captureDir: this.options.captureDir,
      placement: this.options.placement?.(character, settings) ?? null, platform: this.options.platform,
      previewRendezvous: this.options.previewRendezvous?.() });
    if (this.launch(executable, [...this.options.prefix ?? [], ...args], studio)) {
      this.setState({ kind: 'running' });
      this.watchStartup(this.generation, startupPath, character, seconds(), 'starting');
    }
  }

  private watchStartup(gen: number, path: string, character: string, began: number, lastStage: LoadingStage): void {
    const child = this.child;
    if (gen !== this.generation || child === null || !running(child)) return;
    const link = this.options.link;
    let stage = lastStage;
    const status = readStartupStatus(path, child.pid!);
    if (status !== null) {
      if (status.stage === 'failed') {
        this.clearStartupStatus();
        const failure: Failure = { code: status.code ?? 'load_failed', ...(status.detail !== undefined && { detail: status.detail }) };
        this.startupFailure = failure;
        this.log(`AVATAR_LOADING character=${character} stage=failed code=${failure.code}${failure.detail !== undefined ? ` detail=${failure.detail}` : ''}`);
        link?.rendererFailed(character, failure);
        return this.setLoading({ kind: 'failed', message: failureReason(failure.code, 'load_failed'), ...failure });
      }
      if (status.stage === 'ready') {
        if (link === null || (link.connected && link.currentCharacter === status.character)) {
          this.clearStartupStatus();
          return this.setLoading({ kind: 'hidden' });
        }
        stage = 'connecting';
      } else stage = status.stage;
    }
    if ((seconds() - began) / this.startupScale >= RENDERER_TIMING.startup) {
      // Its exit goes through the backoff with this failure, as a crash does.
      this.quitReasons.set(gen, { reason: 'startup_timeout', logged: false });
      const failure = { code: 'startup_timeout', detail: `no ready startup status within ${RENDERER_TIMING.startup} s` };
      this.startupFailure = failure;
      child.kill('SIGKILL');
      this.clearStartupStatus();
      link?.rendererFailed(character, failure);
      return this.setState(failedState(failure));
    }
    if (stage !== lastStage) {
      this.log(`AVATAR_LOADING character=${character} stage=${stage}`);
      this.setLoading({ kind: 'loading', character, stage });
    }
    this.after(RENDERER_TIMING.poll / this.scale, () => this.watchStartup(gen, path, character, began, stage));
  }

  /** Spawns with stdout and stderr appended to `<support>/logs/avatar.log`; false (and failed) when it cannot. An exit on its
   *  own logs the last `error:` line this run wrote there as its cause. */
  private launch(executable: string, args: string[], studio?: StudioScene): boolean {
    this.setState({ kind: 'starting' });
    this.generation += 1;
    const gen = this.generation;
    const avatarLog = logPath(this.config.supportDir, 'avatar');
    try {
      mkdirSync(join(this.config.supportDir, 'logs'), { recursive: true, mode: 0o700 });
    } catch { /* the log then does not open either */ }
    let logStart = 0;
    const began = performance.now();
    const env = rendererEnvironment(args, this.config.supportDir, process.env, studio);
    const room = studio && env.AAC_ROOM_PACKAGE !== undefined ? { id: studio.id, dir: env.AAC_ROOM_PACKAGE } : null;
    this.roomShown = room !== null;
    this.options.onRoom?.(room);
    const child = spawnWithLog(avatarLog, (fd, size) => {
      logStart = size;
      return spawn(executable, args, { windowsHide: true, env, stdio: ['ignore', fd, fd] });
    });
    if (typeof child === 'string') {
      this.setState({ kind: 'failed', reason: child });
      return false;
    }
    this.startedAt = began;
    if (child.pid === undefined) {
      // spawn reports ENOENT and EACCES asynchronously with no pid.
      child.once('error', (e: NodeJS.ErrnoException) => {
        if (gen === this.generation) this.setState({ kind: 'failed', reason: launchFailure(e.code, executable) });
      });
      this.clearStartupStatus();
      return false;
    }
    this.child = child;
    this.options.link?.rendererStarted();
    child.once('exit', (code, signal) => {
      this.child = null;
      this.options.link?.rendererStopped();
      const quit = this.quitReasons.get(gen);
      this.quitReasons.delete(gen);
      const how = signal !== null ? `signal=${constants.signals[signal] ?? signal}` : `status=${code}`;
      const cause = quit === undefined && how !== 'status=0' ? lastErrorLine(avatarLog, logStart) : null;
      const outcome = quit !== undefined ? `closed(quit) child=avatar reason=${quit.reason}` : `exit child=avatar ${how}`;
      if (quit?.logged !== true) this.log(`${outcome} runtime=${((performance.now() - began) / 1000).toFixed(3)}s${cause === null ? '' : ` cause=${cause}`}`);
      if (quit === undefined && how !== 'status=0') {
        recordError(this.config.supportDir, { component: 'host', code: 'host_exit', message: how, ...(cause !== null && { detail: cause }) });
      }
      if (gen !== this.generation) return;
      this.generation += 1;
      this.clearStartupStatus();
      // Its own `error: <code>: <detail>`, else its startup status's failure, else the line as the detail of the status's code.
      const failure: Partial<Failure> = (cause !== null ? errorLineFailure(cause) : null) ?? this.startupFailure
        ?? (cause !== null ? causeOf({ detail: detailOf(cause.replace(/^error:\s*/, '')) }) : {});
      const next = rendererExit(code, signal, this.backoff, failure);
      if (quit === undefined && how !== 'status=0' && (next.kind === 'failed' || next.kind === 'backoff')) {
        this.options.link?.rendererFailed(this.launched, { code: next.code ?? 'host_exit', ...causeOf({ detail: next.detail }) });
      }
      this.setState(next);
      const wait = restartDelay(next);
      if (wait === null) return;
      const retry = this.generation;
      this.after(wait, () => {
        if (retry === this.generation) this.startAvatar();
      });
    });
    this.backoff.recordStart();
    return true;
  }

  private async stopNow(reason: string): Promise<void> {
    const child = this.child;
    const live = child !== null && running(child);
    // One the startup deadline killed has its reason already.
    if (live && this.quitReasons.size === 0) this.quitReasons.set(this.generation, { reason, logged: false });
    const gen = this.generation;
    this.generation += 1;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.clearStartupStatus();
    if (child !== null && live) {
      // After quit it gets the whole timeout; SIGTERM would cut its quit path.
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      await stopChild(child, () => { if (this.options.link?.sendQuit(reason) !== true) child.kill('SIGTERM'); }, RENDERER_TIMING.stop * 1000);
      await exited;
    }
    const quit = this.quitReasons.get(gen);
    if (quit !== undefined && !quit.logged) {
      this.log(`closed(quit) child=avatar reason=${quit.reason} runtime=${((performance.now() - this.startedAt) / 1000).toFixed(3)}s`);
      quit.logged = true;
    }
    this.child = null;
    this.setState({ kind: 'stopped' });
  }
}
