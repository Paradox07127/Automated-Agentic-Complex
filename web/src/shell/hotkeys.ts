// Hotkey labels outside the settings page: the combos settings.read saved; an unset or unreadable one shows no key.
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import { hotkeyText } from '../bridge/platformText';

export type HotkeyId = 'hk_quick' | 'hk_look' | 'hk_hide' | 'hk_pass';
export type HotkeyLabels = Partial<Record<HotkeyId, string>>;

const IDS: readonly HotkeyId[] = ['hk_quick', 'hk_look', 'hk_hide', 'hk_pass'];
const KEY = ['hotkey-labels'];
const SAVED_KEY = ['saved-settings'];

export function hotkeyLabels(saved: Readonly<Record<string, unknown>>): HotkeyLabels {
  return Object.fromEntries(IDS.flatMap((id) => (typeof saved[id] === 'string' && saved[id] !== '' ? [[id, hotkeyText(saved[id])]] : [])));
}

/** Read again on every mount and when native changes a saved value. */
export function useHotkeyLabels(): HotkeyLabels {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: KEY, queryFn: async () => hotkeyLabels((await getBridge().settings.read()).saved) });
  useEffect(() => getBridge().settings.onChange(() => void qc.invalidateQueries({ queryKey: KEY })), [qc]);
  return q.data ?? {};
}

/** The read of every saved value, for callers that must tell an unread value from an unset one; read again on every mount and when
 *  native changes one. */
export function useSavedSettingsRead() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: SAVED_KEY, queryFn: async () => (await getBridge().settings.read()).saved });
  useEffect(() => getBridge().settings.onChange(() => void qc.invalidateQueries({ queryKey: SAVED_KEY })), [qc]);
  return q;
}

/** Every saved value, for text that names a key by its setting id; `{}` while unread. */
export function useSavedSettings(): Readonly<Record<string, unknown>> {
  return useSavedSettingsRead().data ?? {};
}
