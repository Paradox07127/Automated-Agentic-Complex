// The bridge's `settings` ops: the editable rows' schema, the saved values, and the checks a save or a destructive change needs.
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
}

export interface SettingsSaveResult {
  restart: 'none' | 'avatar' | 'backend';
  notApplied: SettingId[];
  error?: string;
}

/** What every page says when the shell refused a settings.save. The shell's `error` may carry an option key or a system
 *  message: logged, not shown. */
export function saveRefused(error: string): string {
  console.warn('settings.save refused', error);
  return i18next.t('shell:saveRefused');
}

/** `settings.onChange`: saved values changed, by any page, window or menu. */
export interface SettingsChange {
  ids: SettingId[];
}

export type HotkeyCheck = { ok: true } | { ok: false; conflictWith: string };

/** Whether a save would take a 代理 URL: `scheme` not http(s):// or socks5(h)://, `credentials` a user or password in it, `form`
 *  more than host and port or a space or control character. */
export type ProxyCheck = { ok: true } | { ok: false; reason: 'scheme' | 'credentials' | 'form' };

/** What turning a destructive setting off would delete now, by agentd category; `total` sums `counts`. */
export interface DeletionPreview {
  total: number;
  counts: Record<string, number>;
}

/** An audio input `settings.microphones` lists: an id that stays across plugs and restarts, the system's name, and whether the system
 *  records from it by default. */
export interface MicDevice {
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
  /** The shell's own check of config.json `proxy_url`; empty is none, and valid. */
  validateProxy(url: string): Promise<ProxyCheck>;
  /** The audio inputs now, read without opening one; empty while the platform helper does not answer. */
  microphones(): Promise<MicDevice[]>;
  recordHotkey(id: SettingId): Promise<string | null>;
  wipeLocalData(): Promise<void>;
  /** Pushes the ids whose saved value the native side changed outside the settings pages; read them again. */
  onChange(cb: (c: SettingsChange) => void): Unsubscribe;
}
