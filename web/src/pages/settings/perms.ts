import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgenticComplexBridge, PermissionState } from '../../bridge';
import type { PermissionRow } from '../../domain';
import i18next from '../../i18n';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import type { PluginState } from '../../shell/plugins';
import type { PermissionKind } from '../../../../protocol/ui-bridge/shell.mts';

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

/** The features on now that use a kind: the plug-ins listing it in plugins.json `permissions` or `asks_permissions`; 通知 serves 使用系统通知. `needed`: only those that cannot work without it. */
export function permUsers(kind: PermissionKind, plugins: PluginState, sysnotify: boolean, needed = false): string[] {
  if (kind === 'notifications') return sysnotify ? [i18next.t('settingsItems:items.system_notifications')] : [];
  const kinds = (p: (typeof PLUGINS)[number]): readonly string[] => (needed ? p.permissions : [...p.permissions, ...p.asks_permissions]);
  return PLUGINS.filter((p) => plugins[p.id] && kinds(p).includes(kind)).map((p) => i18next.t(`plugins:${p.id}`));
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

/** Terminal and the browser are listed under the app only once asked: not asked yet is unconfirmed rather than refused. */
export const unconfirmed = (row: PermRow) => (row.kind === 'automation' || row.kind === 'browserAutomation') && row.state === 'notDetermined';

/** A permission a feature lacks, as the features page names it. */
export const permMissingText = (row: PermRow) => i18next.t(unconfirmed(row) ? 'settings:featureBoard.permNotConfirmed' : 'settings:featureBoard.permMissing', { perm: row.label });

/** Whether the system has no audio input at all, counted again as devices come and go; false until counted or when the page cannot count. */
export function useNoMicrophone(): boolean {
  const [none, setNone] = useState(false);
  useEffect(() => {
    const media = navigator.mediaDevices;
    if (!media) return;
    let live = true;
    const count = () =>
      void media.enumerateDevices().then(
        (list) => live && setNone(!list.some((d) => d.kind === 'audioinput')),
        () => {},
      );
    count();
    media.addEventListener('devicechange', count);
    return () => {
      live = false;
      media.removeEventListener('devicechange', count);
    };
  }, []);
  return none;
}

type Reading ={ kind: 'loading' } | { kind: 'unread' } | { kind: 'read'; states: Partial<Record<PermissionKind, PermissionState>> };

/** The permission rows with the states the shell reports; a kind it leaves out (Windows asks for the microphone and notifications only) reads `unsupported`. */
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
    return PERM_INFO.map((p) => ({ ...p, state: reading.states[p.kind] ?? 'unsupported' }));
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
