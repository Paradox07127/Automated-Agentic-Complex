// The bridge's `settings` ops: the editable rows' schema, the saved values, and the checks a save or a destructive change needs.
import type { Unsubscribe } from './protocol';

export type SettingId = string;
export type SettingValue = string | number | boolean | null;

export interface SettingSchema {
  id: SettingId;
  kind: 'toggle' | 'select' | 'text' | 'number' | 'hotkey' | 'slider';
  label: string;
  default: SettingValue;
  /** What a change of this row restarts. */
  restart: 'none' | 'backend' | 'avatar';
  destructive?: boolean;
  options?: Array<{ value: string; label: string }>;
  /** Slider rows: range and step of the stored value; `percent` reads it ×100, `points` is a whole percent read as is. */
  min?: number;
  max?: number;
  step?: number;
  format?: 'percent' | 'points' | 'degrees' | 'days' | 'gigabytes';
}

export interface SettingsSnapshot {
  /** null: a switch that would read more than an earlier version did, and the user has not said whether it may. It is off, and what that
   *  version gathered is kept until then. */
  saved: Record<SettingId, SettingValue>;
  statuses: Record<SettingId, string>;
  /** Fix-action ids (protocol/errors errors.json) a row's status offers, e.g. `open_permissions`; absent when none does. */
  statusActions?: Record<SettingId, string[]>;
}

interface SettingsSaveResult {
  restart: 'none' | 'avatar' | 'backend';
  /** What the asked rows, and those the save changed with them (a 画质总档's rows, or 自定义), now hold. */
  values: Record<SettingId, SettingValue>;
  notApplied: SettingId[];
  /** A failure code; the save wrote nothing. */
  error?: string;
  /** The shell's own sentence for the user, for a value it does not take. */
  message?: string;
}

/** `settings.onChange`: saved values changed, by any page, window or menu. */
export interface SettingsChange {
  ids: SettingId[];
}

export type HotkeyCheck = { ok: true } | { ok: false; conflictWith: string };

/** What turning a destructive setting off would delete now, by agentd category; `total` sums `counts`. */
interface DeletionPreview {
  total: number;
  counts: Record<string, number>;
}

/** An audio device: an id that stays across plugs and restarts, the system's name, and whether it is the system's default. */
export interface AudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface SettingsOps {
  /** Only ids the UI may edit. */
  schema(): Promise<SettingSchema[]>;
  read(): Promise<SettingsSnapshot>;
  desktopShortcut(enabled?: boolean): Promise<boolean | null>;
  save(changes: Record<SettingId, SettingValue>): Promise<SettingsSaveResult>;
  /** Keeps a copy of the user's own picture, a WebP in base64, and makes it their avatar: `userAvatar` becomes the name it is served by, `/user-avatar/<name>.webp`. */
  saveOwnAvatar(picture: string): Promise<SettingsSaveResult>;
  /** Counts for the danger dialog of a destructive setting; deletes nothing. */
  previewDestructive(id: SettingId): Promise<DeletionPreview>;
  validateHotkey(id: SettingId, combo: string): Promise<HotkeyCheck>;
  /** The audio inputs and outputs now, read without opening one; rejects while the platform helper does not answer. */
  microphones(): Promise<AudioDevice[]>;
  speakers(): Promise<AudioDevice[]>;
  /** Records the next hot key for `id`, or cancels an active recording when `id` is null. */
  recordHotkey(id: SettingId | null): Promise<string | null>;
  wipeLocalData(): Promise<void>;
  /** Pushes the ids whose saved value the native side changed outside the settings pages; read them again. */
  onChange(cb: (c: SettingsChange) => void): Unsubscribe;
}
