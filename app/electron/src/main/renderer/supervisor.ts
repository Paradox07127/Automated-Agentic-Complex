// Starts the avatar renderer with its arguments and follows its startup-status file.
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { type ChildState, failedState, failureReason, sameState } from '../../common/agentd.ts';
import { detailOf, type Failure, failureOf } from '../../common/c3.ts';
import { rendererExit, rendererPreflight } from '../../common/components.ts';
import type { Config } from '../../common/config.ts';
import { modArgument, storedModSettings } from '../../common/looks.ts';
import { savedAppearance, savedHiddenLayers } from '../../common/placement.ts';
import { current, settingValues } from '../../common/settings.ts';
import { ChildSupervisor, seconds } from '../agentd/supervisor.ts';
import { errorLineFailure } from '../child.ts';
import { recordError } from '../log.ts';
import { bundledRenderer, rendererExcludesCapture, shellPlatform } from '../platform/index.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

/** Seconds. */
const RENDERER_TIMING = { startup: 180, poll: 0.2, stop: 4 } as const;

const STAGES = ['starting', 'loading_character', 'loading_animations', 'preparing_graphics', 'connecting', 'ready', 'failed'] as const;
type LoadingStage = typeof STAGES[number];

/** What the loading panel shows; `code` and `detail` the failure's, where known. */
export type Loading =
  | { kind: 'hidden' }
  | { kind: 'loading'; character: string; stage: LoadingStage }
  | ({ kind: 'recovering'; character: string; seconds: number } & Partial<Failure>)
  | ({ kind: 'failed'; message: string } & Partial<Failure>);

/** Null when the file is missing, half written, not the schema or another pid's; `code` and `detail` the failure's
 *  (protocol/errors/README.md) when the file has them. */
function readStartupStatus(path: string, pid: number): ({ character: string; stage: LoadingStage } & Partial<Failure>) | null {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>, stage = STAGES.find((s) => s === v.stage);
    if (v.schema !== 'endfield-startup/v1' || v.pid !== pid || typeof v.character !== 'string' || stage === undefined) return null;
    return { character: v.character, stage, ...failureOf({ reason: v.code, detail: v.detail }) };
  } catch {
    return null;
  }
}

/** config.json's settings as settings.ts `current` reads them: each value its row does not take is the row's default. */
const settingReaders = (s: Record<string, unknown>) => {
  const values = current(settingValues(s), null, shellPlatform()).values;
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
    '--agentic-complex-step-sounds', flag('step_sounds') ? option('step_sounds_volume') : '0',
    '--agentic-complex-step-ground', option('step_sounds_ground'),
    '--agentic-complex-speech-expressions', flag('speech_expressions') ? 'on' : 'off',
    ...(bust ? [] : ['--agentic-complex-camera-zoom', camera('zoom')]),
    '--agentic-complex-camera-sway', flag('render_camera_sway') ? '1' : '0',
    '--agentic-complex-camera-track', option('render_camera_track'),
    '--agentic-complex-capture-dir', captureDir,
    ...(bust ? ['--agentic-complex-camera-framing', 'bust', '--agentic-complex-camera-distance', camera('distance'),
      '--agentic-complex-camera-fov', camera('fov')] : []),
  ];
}

interface LaunchInput {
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
  /** `--agentic-complex-placement`'s value; null or absent without a remembered placement. */
  placement?: string | null;
  platform: ShellPlatform;
  /** The preview addon's `rendezvous()`; absent without the addon or its rendezvous. */
  previewRendezvous?: string;
  /** The card table's props package file (commands/table.ts propsPackage); null or absent without one. */
  props?: string | null;
}

/** The renderer's launch arguments. */
export function rendererArguments(o: LaunchInput): string[] {
  const { config, settings, state, character, platform } = o;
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
  // The renderer excludes itself from capture only when passed 1; unsaved is on, as the settings page shows it.
  if (rendererExcludesCapture(platform)) args.push('--agentic-complex-hide-on-screen-capture', settings.hide_on_screen_capture !== false ? '1' : '0');
  args.push(...(config.characters.find((c) => c.id === character)?.avatarArgs ?? []));
  if (o.props) args.push('--agentic-complex-props', o.props);
  if (o.socketPath !== null) args.push('--agentic-complex-host-socket', o.socketPath);
  if (o.previewRendezvous !== undefined) args.push('--agentic-complex-preview-rendezvous', o.previewRendezvous);
  return args;
}

/** `<avatar_app>/Contents/MacOS/<CFBundleExecutable>` from an XML Info.plist; null when it names none. */
function bundleExecutable(avatarApp: string): string | null {
  let plist: string;
  try {
    plist = readFileSync(join(avatarApp, 'Contents/Info.plist'), 'utf8');
  } catch {
    return null;
  }
  const name = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
  return name === undefined ? null : join(avatarApp, 'Contents/MacOS', name);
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

interface RendererOptions {
  config: Config;
  reload?: () => Config;
  /** config.json and state.json, read at each launch. */
  settings(): Record<string, unknown>;
  state(): Record<string, unknown>;
  /** The character to launch; empty for none. */
  character(): string;
  /** The character's `--agentic-complex-placement` value at launch (AvatarPlacer.launchPlacement); absent for none. */
  placement?(character: string): string | null;
  /** null runs the renderer without C3. */
  link: RendererLink | null;
  captureDir: string;
  /** Windows has no .app bundle to find the executable in. */
  platform: ShellPlatform;
  /** `LaunchInput.previewRendezvous`, read at each launch. */
  previewRendezvous?(): string | undefined;
  /** `LaunchInput.props`, read at each launch. */
  props?(): string | null;
  /** Arguments before the renderer's own: the tests run a Node script with `process.execPath` as the executable. */
  prefix?: string[];
  onStatus?: (state: ChildState) => void;
  onLoading?: (loading: Loading) => void;
  /** Scales the backoff and the startup poll; tests shorten the backoff with it. */
  timeScale?: number;
  /** Scales the startup deadline alone, for the test that waits it out: a renderer starting slowly under load must not
   *  outlast a deadline the backoff tests shortened. */
  startupTimeScale?: number;
}

/** The `code` and `detail` a state has. */
const causeOf = (s: { code?: string; detail?: string }): Partial<Failure> =>
  ({ ...(s.code !== undefined && { code: s.code }), ...(s.detail !== undefined && { detail: s.detail }) });

export class RendererSupervisor extends ChildSupervisor<RendererOptions> {
  protected readonly name = 'avatar';
  protected readonly grace = RENDERER_TIMING.stop;
  private startupPath: string | null = null;
  /** The character the running renderer was launched as, and the failure its startup status reported. */
  private launched = '';
  private startupFailure: Failure | null = null;
  private enabled = true;
  /** Set by start: start-up has her launch place, so a show, restart, retry or agentd coming up may launch her. */
  private launchable = false;
  private _loading: Loading = { kind: 'hidden' };

  constructor(options: RendererOptions) {
    super(options);
    this.scale = options.timeScale ?? 1;
  }

  get loading(): Loading { return this._loading; }

  /** Once start-up has what her launch place needs (the display keys on Windows). */
  start(): void {
    this.launchable = true;
    this.startChild();
  }

  /** agentd came up: launches a renderer that is stopped. */
  startIfStopped(): void {
    if (this.current.kind === 'stopped') this.startChild();
  }

  /** Hidden avatars own no renderer process. Wait for the previous child before starting again. */
  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      void this.halt('hidden');
      return;
    }
    this.backoff.reset();
    if (this.stopping) void this.stopping.then(() => this.startChild());
    else this.startChild();
  }

  /** After a sent C3 quit she gets the whole grace; SIGTERM would cut her quit path. */
  protected ask(child: ChildProcess, reason: string): void {
    if (this.options.link?.sendQuit(reason) !== true) child.kill('SIGTERM');
  }

  private setLoading(loading: Loading): void {
    this._loading = loading;
    this.options.onLoading?.(loading);
  }

  protected override setState(state: ChildState): void {
    if (sameState(this.current, state)) return;
    if (state.kind === 'stopped') this.setLoading({ kind: 'hidden' });
    else if (state.kind === 'backoff') this.setLoading({ kind: 'recovering', character: this.options.character(), seconds: state.seconds, ...causeOf(state) });
    else if (state.kind === 'failed') this.setLoading({ kind: 'failed', message: state.reason, ...causeOf(state) });
    super.setState(state);
  }

  private clearStartupStatus(): void {
    if (this.startupPath !== null) rmSync(this.startupPath, { force: true });
    this.startupPath = null;
  }

  protected startChild(): void {
    if (this.ended || !this.launchable || !this.enabled || this.stopping || this.child) return;
    const failure = rendererPreflight(this.config);
    if (failure !== null) return this.setState(failure);
    const character = this.options.character();
    // A text-only character, or none, has nothing to show; stopped hides the loading panel without an error.
    if (character === '' || this.config.characters.find((c) => c.id === character)?.renderEnabled === false) {
      return this.setState({ kind: 'stopped' });
    }
    const link = this.options.link;
    if (link !== null && !link.listening) return this.setState(failedState(link.startFailure ?? { code: 'link_start_failed' }, 'link_start_failed'));
    const { executable, missing } = this.config.avatarExecutable !== null ? { executable: this.config.avatarExecutable, missing: '' }
      : bundledRenderer(() => bundleExecutable(this.config.avatarApp), this.options.platform);
    if (executable === null) return this.setState({ kind: 'failed', reason: missing });
    this.clearStartupStatus();
    const run = join(this.config.supportDir, 'run');
    try {
      mkdirSync(run, { recursive: true });
    } catch {
      return this.setState({ kind: 'failed', reason: i18n.t('appMain:renderer.runDirFailed') });
    }
    const startupPath = this.startupPath = join(run, `startup-${randomUUID().toUpperCase()}.json`);
    this.launched = character;
    this.startupFailure = null;
    this.setLoading({ kind: 'loading', character, stage: 'starting' });
    const args = rendererArguments({ config: this.config, settings: this.options.settings(), state: this.options.state(), character,
      parentPid: process.pid, startupPath, socketPath: link?.path ?? null, captureDir: this.options.captureDir,
      placement: this.options.placement?.(character), platform: this.options.platform,
      previewRendezvous: this.options.previewRendezvous?.(), props: this.options.props?.() });
    const child = this.launch(executable, [...this.options.prefix ?? [], ...args]);
    if (child === null) return this.clearStartupStatus();
    link?.rendererStarted();
    child.once('exit', () => link?.rendererStopped());
    this.setState({ kind: 'running' });
    this.watchStartup(child, startupPath, seconds(), 'starting');
  }

  private watchStartup(child: ChildProcess, path: string, began: number, lastStage: LoadingStage): void {
    if (child !== this.child) return;
    const link = this.options.link, character = this.launched;
    let stage = lastStage;
    const status = readStartupStatus(path, child.pid!);
    if (status?.stage === 'failed') {
      this.clearStartupStatus();
      const failure = this.startupFailure = { code: status.code ?? 'load_failed', ...causeOf({ detail: status.detail }) };
      this.log(`AVATAR_LOADING character=${character} stage=failed code=${failure.code}${failure.detail !== undefined ? ` detail=${failure.detail}` : ''}`);
      link?.rendererFailed(character, failure);
      return this.setLoading({ kind: 'failed', message: failureReason(failure.code, 'load_failed'), ...failure });
    }
    if (status?.stage === 'ready' && (link === null || (link.connected && link.currentCharacter === status.character))) {
      this.clearStartupStatus();
      return this.setLoading({ kind: 'hidden' });
    }
    if (status !== null) stage = status.stage === 'ready' ? 'connecting' : status.stage;
    if ((seconds() - began) / (this.options.startupTimeScale ?? 1) >= RENDERER_TIMING.startup) {
      // Its exit goes through the backoff with this failure, as a crash does.
      this.run.asked = 'startup_timeout';
      const failure = this.startupFailure = { code: 'startup_timeout', detail: `no ready startup status within ${RENDERER_TIMING.startup} s` };
      child.kill('SIGKILL');
      this.clearStartupStatus();
      link?.rendererFailed(character, failure);
      return this.setState(failedState(failure));
    }
    if (stage !== lastStage) {
      this.log(`AVATAR_LOADING character=${character} stage=${stage}`);
      this.setLoading({ kind: 'loading', character, stage });
    }
    this.after(RENDERER_TIMING.poll / this.scale, () => this.watchStartup(child, path, began, stage));
  }

  protected override halt(reason: string): Promise<void> {
    this.clearStartupStatus();
    return super.halt(reason);
  }

  protected explains(found: string, how: string): boolean {
    return how !== 'status=0' && found.startsWith('error:');
  }

  protected exited(code: number | null, signal: NodeJS.Signals | null, message: string, cause: string | null): ChildState {
    this.clearStartupStatus();
    const crash = this.run.asked === null && message !== 'status=0';
    if (crash) recordError(this.config.supportDir, { component: 'host', code: 'host_exit', message, ...(cause !== null && { detail: cause }) });
    // Its own `error: <code>: <detail>`, else its startup status's failure, else the line as the detail of the status's code.
    const failure: Partial<Failure> = (cause !== null ? errorLineFailure(cause) : null) ?? this.startupFailure
      ?? (cause !== null ? causeOf({ detail: detailOf(cause.replace(/^error:\s*/, '')) }) : {});
    const next = rendererExit(code, signal, this.backoff, failure);
    if (crash && (next.kind === 'failed' || next.kind === 'backoff')) {
      this.options.link?.rendererFailed(this.launched, { code: next.code ?? 'host_exit', ...causeOf({ detail: next.detail }) });
    }
    return next;
  }
}
