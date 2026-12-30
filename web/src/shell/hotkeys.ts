// The hot keys outside the settings page: each one's config.json name and its text, by row id.
import { useMemo } from 'react';
import { SETTINGS } from '../../../protocol/settings/settings.generated.mts';
import { hotkeyText, shellPlatform } from '../bridge/platformText';
import { useQuery } from '@tanstack/react-query';
import { SAVED_QUERY } from '../data/settings';

const ROWS = SETTINGS.filter((s) => s.kind === 'hotkey' || s.id === 'hk_figure');
export type HotkeyNames = Readonly<Record<string, string>>;

/** Each row's default on this system. */
const defaultHotkeys = (): HotkeyNames =>
  Object.fromEntries(ROWS.map((s) => [s.id, (shellPlatform() === 'windows' ? s.windowsDefault : undefined) ?? String(s.default)]));

/** '' for a key the user cleared; the defaults until the settings are read. */
export function useHotkeyNames(): HotkeyNames {
  // A page that swaps its content on a failed read would mount this again and read for ever.
  const saved = useQuery({ ...SAVED_QUERY, retryOnMount: false }).data?.saved;
  return useMemo(() => {
    const names = defaultHotkeys();
    return saved ? Object.fromEntries(Object.entries(names).map(([id, name]) => [id, typeof saved[id] === 'string' ? saved[id] : name])) : names;
  }, [saved]);
}

export type HotkeyLabels = Readonly<Partial<Record<string, string>>>;

/** The keys that are set, as the user reads them. */
export function useHotkeyLabels(): HotkeyLabels {
  const names = useHotkeyNames();
  return useMemo(() => Object.fromEntries(Object.entries(names).filter(([, name]) => name !== '').map(([id, name]) => [id, hotkeyText(name)])), [names]);
}
