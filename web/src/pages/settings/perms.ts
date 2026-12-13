import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgenticComplexBridge, PermissionKind, PermissionState } from '../../bridge';
import type { PermissionRow } from '../../domain';
import i18next from '../../i18n';
import type { PluginId, PluginState } from '../../shell/plugins';

/** A permission row; `loading` until the shell answers, `unread` when it could not. */
export type PermRow = Omit<PermissionRow, 'state'> & { state: PermissionState | 'loading' | 'unread' };

/** A kind's name and purpose, read in the display language, with the features it unlocks. */
const info = (kind: PermissionKind, features: () => string[]): Omit<PermRow, 'state'> => ({
  kind,
  get label() {
    return i18next.t(`settings:perms.${kind}.label`);
  },
  get purpose() {
    return i18next.t(`settings:perms.${kind}.purpose`);
  },
  get features() {
    return features();
  },
});

/** Every kind the shell reports, with what it unlocks. */
const PERM_INFO: Array<Omit<PermRow, 'state'>> = [
  info('screenRecording', () => [i18next.t('plugins:screen_reading'), i18next.t('plugins:screen_awareness'), i18next.t('plugins:computer_use')]),
  info('accessibility', () => [i18next.t('settingsItems:items.share_window_text'), i18next.t('plugins:computer_use')]),
  info('microphone', () => [i18next.t('settingsItems:items.voice_hotkey')]),
  info('inputMonitoring', () => [i18next.t('settingsItems:items.voice_hotkey')]),
  info('automation', () => [i18next.t('settings:perms.automation.feature')]),
  info('browserAutomation', () => [i18next.t('settings:perms.browserAutomation.feature')]),
  info('notifications', () => [i18next.t('settings:perms.notifications.feature')]),
];

/** The plug-ins whose features use each kind; 通知 serves 使用系统通知. */
const USED_BY: Record<PermissionKind, readonly PluginId[] | 'sysnotify'> = {
  screenRecording: ['screen_reading', 'screen_awareness', 'computer_use'],
  accessibility: ['screen_awareness', 'computer_use'],
  microphone: ['voice'],
  inputMonitoring: ['voice'],
  // Jumping to an agent's terminal, and running a kernel's login command in Terminal.
  automation: ['coding_sessions', 'personal_agent', 'harness_bridge'],
  browserAutomation: ['screen_awareness'],
  notifications: 'sysnotify',
};

/** Whether a kind not granted needs your attention: a feature that uses it is on. */
export function permNeeded(kind: PermissionKind, plugins: PluginState, sysnotify: boolean): boolean {
  const by = USED_BY[kind];
  return by === 'sysnotify' ? sysnotify : by.some((p) => plugins[p]);
}

/** A permission row's ⓘ: what it lets the app do and what stops without it; the rest keep their purpose line. */
export const PERM_TIP: Partial<Record<PermissionKind, string>> = {
  get screenRecording() { return i18next.t('settings:perms.screenRecording.tip'); },
  get accessibility() { return i18next.t('settings:perms.accessibility.tip'); },
  get microphone() { return i18next.t('settings:perms.microphone.tip'); },
  get inputMonitoring() { return i18next.t('settings:perms.inputMonitoring.tip'); },
  get automation() { return i18next.t('settings:perms.automation.tip'); },
  get browserAutomation() { return i18next.t('settings:perms.browserAutomation.tip'); },
  get notifications() { return i18next.t('settings:perms.notifications.tip'); },
};

type Reading = { kind: 'loading' } | { kind: 'unread' } | { kind: 'read'; states: Partial<Record<PermissionKind, PermissionState>> };

/** The permission rows with the states the shell reports; a kind it leaves out is not shown once read. */
export function usePerms(bridge: AgenticComplexBridge) {
  const [reading, setReading] = useState<Reading>({ kind: 'loading' });
  useEffect(() => {
    let live = true;
    bridge.permissions.status().then(
      (s) => live && setReading({ kind: 'read', states: s }),
      () => live && setReading({ kind: 'unread' }),
    );
    return () => {
      live = false;
    };
  }, [bridge]);
  const perms = useMemo<PermRow[]>(() => {
    if (reading.kind !== 'read') return PERM_INFO.map((p) => ({ ...p, state: reading.kind }));
    return PERM_INFO.flatMap((p) => {
      const state = reading.states[p.kind];
      return state ? [{ ...p, state }] : [];
    });
  }, [reading]);
  const recheckPerms = useCallback(
    async (kind?: PermissionKind): Promise<PermissionState | null> => {
      try {
        const s = await bridge.permissions.status();
        setReading({ kind: 'read', states: s });
        return kind ? (s[kind] ?? null) : null;
      } catch {
        setReading({ kind: 'unread' });
        return null;
      }
    },
    [bridge],
  );
  return { perms, recheckPerms };
}
