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
  private readonly ports: HotkeyPorts;

  constructor(ports: HotkeyPorts) {
    this.ports = ports;
    live = this;
  }

  register(key: string, name: string, action: () => void): void {
    // Kept even when nothing registers, so `update` can register a new name for it.
    this.actions.set(key, action);
    this.failed.delete(key);
    if (name === '') return;
    const accel = accelerator(name, this.ports.platform);
    if (accel === null) {
      this.failed.set(key, name);
      return this.ports.log(`HOTKEY bad_hotkey ${key} ${name}`);
    }
    this.held.set(key, { accel, name });
    if (!paused) this.claim(key);
  }

  has(key: string): boolean { return this.actions.has(key); }

  update(key: string, name: string): void {
    const held = this.held.get(key);
    if (held !== undefined && !paused) this.ports.unregister(held.accel);
    this.held.delete(key);
    this.register(key, name, this.actions.get(key)!);
    if (this.held.has(key)) this.ports.log(`HOTKEY updated ${key} ${name}`);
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
    this.ports.notify(i18n.t('appCommon:hotkey.title'), i18n.t('appCommon:hotkey.taken', {
      name: news.map(([key, name]) => `${itemLabel(key)} ${hotkeyCaps(name, this.ports.platform)}`).join(i18n.t('appCommon:listSeparator')) }));
  }

  stop(): void {
    if (!paused) for (const { accel } of this.held.values()) this.ports.unregister(accel);
    this.held.clear();
    if (live === this) live = null;
  }

  hold(on: boolean): void {
    for (const [key, { accel }] of [...this.held]) {
      if (on) this.claim(key);
      else this.ports.unregister(accel);
    }
    if (on) this.tell();
  }

  private claim(key: string): void {
    const { accel, name } = this.held.get(key)!;
    if (this.ports.register(accel, () => this.actions.get(key)?.())) return;
    this.held.delete(key);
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
