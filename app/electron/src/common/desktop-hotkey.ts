// The global hot keys: config.json's names as global shortcuts. A name that is no hot key, or one another program holds,
// logs, and with a `notify` port (快速输入's) also posts a notification. A recorded key press as config.json names it.
import { i18n } from './i18n.ts';
import type { SelectionDecision } from './screen-context.ts';
import { canonicalHotkey, hotkeyCaps } from './settings.ts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

const PARTS: Record<string, string> = { control: 'Control', option: 'Alt', shift: 'Shift', command: 'Command', space: 'Space' };

/** The Electron accelerator for a config.json name; null for right option or right control, which a global shortcut cannot
 *  hold, and for a name `canonicalHotkey` refuses. */
export function accelerator(name: string, platform: ShellPlatform): string | null {
  const canonical = canonicalHotkey(name, platform);
  if (canonical === null || canonical === 'right_option' || canonical === 'right_control') return null;
  return canonical.split('+').map((p) => PARTS[p] ?? p.toUpperCase()).join('+');
}

export interface HotkeyPorts {
  /** globalShortcut.register: false when the system refused it. */
  register(accelerator: string, pressed: () => void): boolean;
  unregister(accelerator: string): void;
  log(line: string): void;
  /** Posts a notification when a name is no hot key or another program holds it; absent posts none. */
  notify?(title: string, body: string): void;
  platform: ShellPlatform;
}

/** The desktop commands' hot key ids, which their log lines carry. */
export const HOTKEY_IDS = { look: 3, toggleAvatar: 4, clickThrough: 5, radialMenu: 6, selection: 7, talk: 8, quickInput: 9 } as const;

/** Every GlobalHotkeys holding a key, and whether a hot key recording has released them all. */
const live = new Set<GlobalHotkeys>();
let paused = false;

/** While a hot key is recorded (`on`) our own global hot keys are released, so that their combinations reach the
 *  recording window instead of their commands; `on` false takes them again. */
export function pauseHotkeys(on: boolean): void {
  if (on === paused) return;
  paused = on;
  for (const keys of live) keys.hold(!on);
}

export class GlobalHotkeys {
  /** The names that did not register (no hot key, or another program holds it), by id. */
  readonly failed = new Map<number, string>();
  private readonly actions = new Map<number, () => void>();
  private readonly held = new Map<number, { accel: string; name: string }>();
  private readonly ports: HotkeyPorts;

  constructor(ports: HotkeyPorts) {
    this.ports = ports;
  }

  /** Registers `name` as hot key `id`; empty registers nothing. During a recording it registers when the recording ends. */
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

  /** Registers `name` in place of hot key `id`'s current combination, with the action it was registered with. */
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

  /** Takes (`on`) or releases every held key; one another program took meanwhile fails as at its register. */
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

/** Electron's `before-input-event` key input, as far as recording a hot key reads it. */
export interface KeyInput { type: string; code: string; control: boolean; alt: boolean; shift: boolean; meta: boolean }

/** The hot key names' key table by physical key (`KeyboardEvent.code`). */
const CODE_KEYS = new Map<string, string>([['Space', 'space'],
  ...[...'abcdefghijklmnopqrstuvwxyz'].map((c): [string, string] => [`Key${c.toUpperCase()}`, c]),
  ...[...'0123456789'].map((d): [string, string] => [`Digit${d}`, d]),
  ...Array.from({ length: 12 }, (_, i): [string, string] => [`F${i + 1}`, `f${i + 1}`])]);

/** `control+option+shift+command+<key>`; null for a key outside the table, and for a
 *  letter, digit or Space without control, option or command. */
export function recordedHotkey(input: KeyInput): string | null {
  const key = CODE_KEYS.get(input.code);
  if (key === undefined) return null;
  const fn = key.length > 1 && key.startsWith('f');
  if (!fn && !input.control && !input.alt && !input.meta) return null;
  const held = ([[input.control, 'control'], [input.alt, 'option'], [input.shift, 'shift'], [input.meta, 'command']] as const)
    .filter(([down]) => down).map(([, name]) => name);
  return [...held, key].join('+');
}

/** DesktopCommand's `selection` and `selectionRefused`, sent just before the 快速输入 open. */
export type SelectionCommand =
  | { kind: 'selection'; source: 'selection' | 'clipboard'; text: string; app: string | null; truncated: boolean }
  | { kind: 'selectionRefused'; message: string };

/** What 快速输入 opens with after a `hotkey_selection` read; nothing for an empty read. */
export function selectionCommand(decision: SelectionDecision, app: string | null): SelectionCommand | undefined {
  switch (decision.kind) {
    case 'read': return { kind: 'selection', source: decision.read.source, text: decision.read.text, app, truncated: decision.read.truncated };
    case 'refused': return { kind: 'selectionRefused', message: decision.message };
    case 'empty': return undefined;
  }
}
