// Hotkey labels outside the settings page: the combos settings.read saved; an unset or unreadable one shows no key.
import { useMemo } from 'react';
import { hotkeyText } from '../bridge/platformText';
import { useSavedSettings } from '../data/settings';

export type HotkeyId = 'hk_quick' | 'hk_look' | 'hk_hide' | 'hk_pass';
export type HotkeyLabels = Partial<Record<HotkeyId, string>>;

const IDS: readonly HotkeyId[] = ['hk_quick', 'hk_look', 'hk_hide', 'hk_pass'];

export function useHotkeyLabels(): HotkeyLabels {
  const saved = useSavedSettings().data;
  return useMemo(
    () => (saved ? Object.fromEntries(IDS.flatMap((id) => (typeof saved[id] === 'string' && saved[id] !== '' ? [[id, hotkeyText(saved[id])]] : []))) : {}),
    [saved],
  );
}
