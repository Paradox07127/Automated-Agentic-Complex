import { i18n } from './i18n.ts';
import type { SelectionDecision } from './screen-context.ts';
import { canonicalHotkey, hotkeyCaps } from './settings.ts';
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
  notify?(title: string, body: string): void;
  platform: ShellPlatform;
}

export const HOTKEY_IDS = { look: 3, toggleAvatar: 4, clickThrough: 5, radialMenu: 6, selection: 7, talk: 8, quickInput: 9 } as const;

const live = new Set<GlobalHotkeys>();
let paused = false;

/** Our keys are released while one is recorded, so that a combination reaches the recording window. */
export function pauseHotkeys(on: boolean): void {
  if (on === paused) return;
  paused = on;
  for (const keys of live) keys.hold(!on);
}

export class GlobalHotkeys {
  readonly failed = new Map<number, string>();
  private readonly actions = new Map<number, () => void>();
  private readonly held = new Map<number, { accel: string; name: string }>();
  private readonly ports: HotkeyPorts;

  constructor(ports: HotkeyPorts) {
    this.ports = ports;
  }

  register(name: string, id: number, action: () => void): void {
    // Kept even when nothing registers, so `update` can register a new name for it.
    this.actions.set(id, action);
    this.failed.delete(id);
    if (name === '') return;
    const accel = accelerator(name, this.ports.platform);
    if (accel === null) {
      this.failed.set(id, name);
      this.ports.log(`HOTKEY bad_hotkey ${name}`);
      this.ports.notify?.(i18n.t('appCommon:hotkey.title'), i18n.t('appCommon:hotkey.invalid', { name: hotkeyCaps(name, this.ports.platform) }));
      return;
    }
    this.held.set(id, { accel, name });
    live.add(this);
    if (!paused) this.claim(id);
    if (this.held.has(id) && id === HOTKEY_IDS.radialMenu) this.ports.log(`HOTKEY registered id=${id} key=${name}`);
  }

  update(name: string, id: number): void {
    const held = this.held.get(id);
    if (held !== undefined && !paused) this.ports.unregister(held.accel);
    this.held.delete(id);
    const action = this.actions.get(id)!;
    this.register(name, id, action);
    if (this.held.has(id)) this.ports.log(`HOTKEY updated ${id} ${name}`);
  }

  stop(): void {
    if (!paused) for (const { accel } of this.held.values()) this.ports.unregister(accel);
    this.held.clear();
    live.delete(this);
  }

  hold(on: boolean): void {
    for (const [id, { accel }] of [...this.held]) {
      if (on) this.claim(id);
      else this.ports.unregister(accel);
    }
  }

  private claim(id: number): void {
    const { accel, name } = this.held.get(id)!;
    if (this.ports.register(accel, () => this.actions.get(id)?.())) return;
    this.held.delete(id);
    this.failed.set(id, name);
    this.ports.log(`HOTKEY hotkey_failed id=${id} key=${name}`);
    this.ports.notify?.(i18n.t('appCommon:hotkey.title'), i18n.t('appCommon:hotkey.taken', { name: hotkeyCaps(name, this.ports.platform) }));
  }
}

export interface KeyInput { type: string; code: string; control: boolean; alt: boolean; shift: boolean; meta: boolean }

const CODE_KEYS = new Map<string, string>([['Space', 'space'],
  ...[...'abcdefghijklmnopqrstuvwxyz'].map((c): [string, string] => [`Key${c.toUpperCase()}`, c]),
  ...[...'0123456789'].map((d): [string, string] => [`Digit${d}`, d]),
  ...Array.from({ length: 12 }, (_, i): [string, string] => [`F${i + 1}`, `f${i + 1}`])]);

export function recordedHotkey(input: KeyInput): string | null {
  const key = CODE_KEYS.get(input.code);
  if (key === undefined) return null;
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
