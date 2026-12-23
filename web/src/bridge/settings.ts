// The bridge's `settings` ops: the editable rows' schema, the saved values, and the checks a save or a destructive change needs.
import { codeText } from '../domain/errorText';
import i18next from '../i18n';
import type { Unsubscribe } from './protocol';

export type SettingId = string;
export type SettingValue = string | number | boolean | null | string[];

export interface SettingSchema {
  id: SettingId;
  group: string;
  kind: 'toggle' | 'select' | 'text' | 'number' | 'hotkey' | 'path' | 'slider';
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
  format?: 'percent' | 'points' | 'degrees' | 'days';
}

export interface SettingsSnapshot {
  saved: Record<SettingId, SettingValue>;
  statuses: Record<SettingId, string>;
  /** Fix-action ids (protocol/errors errors.json) a row's status offers, e.g. `open_permissions`; absent when none does. */
  statusActions?: Record<SettingId, string[]>;
}

interface SettingsSaveResult {
  restart: 'none' | 'avatar' | 'backend';
  notApplied: SettingId[];
  error?: string;
}

/** What every page says when the shell refused a settings.save: a known code's sentence, else fixed words. The shell's `error`
 *  may carry an option key or a system message: logged, not shown. */
export function saveRefused(error: string): string {
  console.warn('settings.save refused', error);
  return codeText(error) ?? i18next.t('shell:saveRefused');
}

/** `settings.onChange`: saved values changed, by any page, window or menu. */
export interface SettingsChange {
  ids: SettingId[];
}

export type HotkeyCheck = { ok: true } | { ok: false; conflictWith: string };

/** What turning a destructive setting off would delete now, by agentd category; `total` sums `counts`. */
export interface DeletionPreview {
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
  /**
   * Records that the user confirmed a data-deleting change. The web layer has already shown its own danger confirmation,
   * so the native side only logs the consent and must not ask again; `false`: the shell refused, the change is not written.
   */
  confirmDestructive(id: SettingId): Promise<boolean>;
  /** Counts for the danger dialog of a destructive setting; deletes nothing. */
  previewDestructive(id: SettingId): Promise<DeletionPreview>;
  validateHotkey(id: SettingId, combo: string): Promise<HotkeyCheck>;
  /** The audio inputs and outputs now, read without opening one; rejects while the platform helper does not answer. */
  microphones(): Promise<AudioDevice[]>;
  speakers(): Promise<AudioDevice[]>;
  recordHotkey(id: SettingId): Promise<string | null>;
  wipeLocalData(): Promise<void>;
  /** Pushes the ids whose saved value the native side changed outside the settings pages; read them again. */
  onChange(cb: (c: SettingsChange) => void): Unsubscribe;
}
