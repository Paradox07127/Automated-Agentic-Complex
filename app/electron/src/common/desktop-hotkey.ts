import { i18n } from './i18n.ts';
import type { SelectionDecision } from './screen-context.ts';
import { canonicalHotkey, HOTKEY_KEYS, hotkeyCaps, itemLabel } from './settings.ts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

const PARTS: Record<string, string> = { control: 'Control', option: 'Alt', shift: 'Shift', command: 'Command', space: 'Space' };

/** Null for right option and right control, which a global shortcut cannot hold, and for a bad name. */
export function accelerator(name: string, platform: ShellPlatform): string | null {
  const canonical = canonicalHotkey(name, platform);
  if (canonical === null || canonical === 'right_option' || canonical === 'right_control') return null;
  return canonical.split('+').map((p) => PARTS[p] ?? p.toUpperCase()).join('+');
}

export interface HotkeyPorts {
  /** False when the system refused it. */
  register(accelerator: string, pressed: () => void): boolean;
  unregister(accelerator: string): void;
  /** A saved name was refused: `name` is still held, and config.json goes back to it. */
  kept(key: string, name: string): void;
  log(line: string): void;
  notify(title: string, body: string): void;
  platform: ShellPlatform;
}

let live: GlobalHotkeys | null = null;
let paused = false;
/** The names this run has told the user of as not registered, by config.json key. */
const told = new Map<string, string>();

/** Our keys are released while one is recorded, so that a combination reaches the recording window. */
export function pauseHotkeys(on: boolean): void {
  if (on === paused) return;
  paused = on;
  live?.hold(!on);
}

/** The app's global hot keys by config.json key; one object at a time. */
export class GlobalHotkeys {
  /** The names that did not register: no hot key, or another program holds it. */
  readonly failed = new Map<string, string>();
  private readonly actions = new Map<string, () => void>();
  private readonly held = new Map<string, { accel: string; name: string }>();
  /** The keys whose new name was refused in the save now handed on, which is one synchronous run. */
  private readonly stays = new Set<string>();
  /** The names given while a key was recorded, taken up after it. */
  private readonly waiting = new Map<string, string>();
  private readonly ports: HotkeyPorts;

  constructor(ports: HotkeyPorts) {
    this.ports = ports;
    live = this;
  }

  register(key: string, name: string, action: () => void): void {
    this.actions.set(key, action);
    this.update(key, name);
  }

  has(key: string): boolean { return this.actions.has(key); }

  /** A name the system refuses leaves the old one held; empty releases it. */
  update(key: string, name: string): void {
    if (paused) return void this.waiting.set(key, name);
    this.failed.delete(key);
    const old = this.held.get(key), accel = name === '' ? null : accelerator(name, this.ports.platform);
    if (accel !== null && accel === old?.accel) return;
    // One save can move a key onto another row's old one: that row's own update follows, unless it was refused and keeps it.
    if (old !== undefined) for (const [other, { accel: taken }] of this.held) if (taken === accel && !this.stays.has(other)) this.release(other);
    if (name === '') {
      if (old !== undefined) this.release(key);
    } else if (accel !== null && this.claim(key, accel, name)) {
      if (old !== undefined) this.ports.unregister(old.accel);
    } else {
      this.refused(key, name);
      if (old === undefined) return;
      this.stays.add(key);
      queueMicrotask(() => this.stays.clear());
      this.ports.kept(key, old.name);
    }
  }

  /** The user saved `name`: a refusal is told again. */
  saved(key: string, name: string): void {
    told.delete(key);
    this.update(key, name);
    this.tell();
  }

  /** One notification for all failed keys the user was not told of. */
  tell(): void {
    const news = [...this.failed].filter(([key, name]) => told.get(key) !== name);
    if (news.length === 0) return;
    for (const [key, name] of news) told.set(key, name);
    const caps = (name: string) => hotkeyCaps(name, this.ports.platform), gone = news.filter(([key]) => !this.held.has(key));
    const lines: string[] = news.flatMap(([key, name]) => {
      const held = this.held.get(key);
      return held ? [i18n.t('settingsItems:messages.unregisteredHotkeyKept', { keys: caps(name), kept: caps(held.name) })] : [];
    });
    if (gone.length > 0) {
      lines.push(i18n.t('appCommon:hotkey.taken', { name: gone.map(([key, name]) => `${itemLabel(key)} ${caps(name)}`).join(i18n.t('appCommon:listSeparator')) }));
    }
    this.ports.notify(i18n.t('appCommon:hotkey.title'), lines.join('\n'));
  }

  stop(): void {
    if (!paused) for (const { accel } of this.held.values()) this.ports.unregister(accel);
    this.held.clear();
    if (live === this) live = null;
  }

  hold(on: boolean): void {
    for (const [key, { accel, name }] of [...this.held]) {
      if (!on) this.ports.unregister(accel);
      else if (!this.claim(key, accel, name)) {
        this.held.delete(key);
        this.refused(key, name);
      }
    }
    if (!on) return;
    for (const [key, name] of this.waiting) this.update(key, name);
    this.waiting.clear();
    this.tell();
  }

  private claim(key: string, accel: string, name: string): boolean {
    const held = this.ports.register(accel, () => this.actions.get(key)?.());
    if (held) this.held.set(key, { accel, name });
    return held;
  }

  private release(key: string): void {
    this.ports.unregister(this.held.get(key)!.accel);
    this.held.delete(key);
  }

  private refused(key: string, name: string): void {
    this.failed.set(key, name);
    this.ports.log(`HOTKEY hotkey_failed ${key} ${name}`);
  }
}

export interface KeyInput { type: string; code: string; control: boolean; alt: boolean; shift: boolean; meta: boolean }

export function recordedHotkey(input: KeyInput): string | null {
  const key = input.code.replace(/^(Key|Digit)/, '').toLowerCase();
  if (!HOTKEY_KEYS.has(key)) return null;
  const fn = key.length > 1 && key.startsWith('f');
  if (!fn && !input.control && !input.alt && !input.meta) return null;
  const held = ([[input.control, 'control'], [input.alt, 'option'], [input.shift, 'shift'], [input.meta, 'command']] as const)
    .filter(([down]) => down).map(([, name]) => name);
  return [...held, key].join('+');
}

export type SelectionCommand =
  | { kind: 'selection'; source: 'selection' | 'clipboard'; text: string; app: string | null; truncated: boolean }
  | { kind: 'selectionRefused'; message: string };

export function selectionCommand(decision: SelectionDecision, app: string | null): SelectionCommand | undefined {
  switch (decision.kind) {
    case 'read': return { kind: 'selection', source: decision.read.source, text: decision.read.text, app, truncated: decision.read.truncated };
    case 'refused': return { kind: 'selectionRefused', message: decision.message };
    case 'empty': return undefined;
  }
}
