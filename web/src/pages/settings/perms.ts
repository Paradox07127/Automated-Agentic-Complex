import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgenticComplexBridge, PermissionState } from '../../bridge';
import type { PermissionRow } from '../../domain';
import type { VisualStateKey } from '../../domain/states';
import i18next from '../../i18n';
import { noMicrophone } from '../../shell/dictation';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import type { PluginState } from '../../shell/plugins';
import type { PermissionKind } from '../../../../protocol/ui-bridge/shell.mts';

/** A permission row; `loading` until the shell answers, `unread` when it could not. */
export type PermRow = Omit<PermissionRow, 'state'> & { state: PermissionState | 'loading' | 'unread' };

/** Every kind the shell reports, with the text keys of what it unlocks. */
const PERM_FEATURES = [
  ['screenRecording', ['plugins:screen_reading', 'plugins:screen_awareness', 'plugins:computer_use', 'plugins:watch_together', 'plugins:motion_capture']],
  ['accessibility', ['settingsItems:items.share_screen_text', 'plugins:computer_use']],
  ['microphone', ['settingsItems:items.voice_hotkey']],
  ['inputMonitoring', ['settingsItems:items.voice_hotkey']],
  ['automation', ['settings:perms.automation.feature']],
  ['browserAutomation', ['settings:perms.browserAutomation.feature']],
  ['notifications', ['settings:perms.notifications.feature']],
] as const satisfies ReadonlyArray<readonly [PermissionKind, readonly string[]]>;

/** The features on now that use a kind: the plug-ins listing it in plugins.json `permissions` or `asks_permissions`; 通知 serves 使用系统通知. `needed`: only those that cannot work without it. */
export function permUsers(kind: PermissionKind, plugins: PluginState, sysnotify: boolean, needed = false): string[] {
  if (kind === 'notifications') return sysnotify ? [i18next.t('settingsItems:items.system_notifications')] : [];
  const kinds = (p: (typeof PLUGINS)[number]): readonly string[] => (needed ? p.permissions : [...p.permissions, ...p.asks_permissions]);
  return PLUGINS.filter((p) => plugins[p.id] && kinds(p).includes(kind)).map((p) => i18next.t(`plugins:${p.id}`));
}

/** A permission row's ⓘ: what it lets the app do and what stops without it. */
export const permTip = (kind: PermissionKind) => i18next.t(`settings:perms.${kind}.tip`);

/** Terminal and the browser are listed under the app only once asked: not asked yet is unconfirmed rather than refused. */
export const unconfirmed = (row: PermRow) => (row.kind === 'automation' || row.kind === 'browserAutomation') && row.state === 'notDetermined';

/** A permission a feature has not been granted, as the features page names it; while its state is not known, its name alone. */
export const permMissingText = (row: PermRow) =>
  row.state === 'loading' || row.state === 'unread' ? row.label : i18next.t(unconfirmed(row) ? 'settings:featureBoard.permNotConfirmed' : 'settings:featureBoard.permMissing', { perm: row.label });

/** Whether the system has no audio input at all, counted again as devices come and go; false until counted or when the page cannot count. */
export function useNoMicrophone(enabled = true): boolean {
  const [none, setNone] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const media = navigator.mediaDevices;
    if (!media) return;
    let latest = 0;
    const count = () => {
      const read = ++latest;
      void noMicrophone(media).then(
        (none) => read === latest && setNone(none),
        () => {},
      );
    };
    count();
    media.addEventListener('devicechange', count);
    return () => {
      latest++;
      media.removeEventListener('devicechange', count);
    };
  }, [enabled]);
  return enabled && none;
}

type PermissionStates = Partial<Record<PermissionKind, PermissionState>>;

/** The permission rows with the states the shell reports; a kind it leaves out (Windows asks for the microphone and notifications only) reads `unsupported`. */
export function usePerms(bridge: AgenticComplexBridge, enabled = true) {
  const [reading, setReading] = useState<'loading' | 'unread' | PermissionStates>('loading');
  const latest = useRef(0);
  const recheckPerms = useCallback(
    async (kind?: PermissionKind, checked?: (states: PermissionStates) => void): Promise<PermissionState | null> => {
      const read = ++latest.current;
      let states;
      try {
        states = await bridge.permissions.status();
      } catch {
        if (read === latest.current) setReading('unread');
        return null;
      }
      if (read === latest.current) {
        setReading(states);
        checked?.(states);
      }
      return kind ? (states[kind] ?? null) : null;
    },
    [bridge],
  );
  useEffect(() => {
    if (enabled) void recheckPerms();
    return () => { latest.current++; };
  }, [enabled, recheckPerms]);
  const perms = useMemo(
    () =>
      PERM_FEATURES.map(([kind, features]): PermRow => ({
        kind,
        label: i18next.t(`settings:perms.${kind}.label`),
        features: features.map((key) => i18next.t(key)),
        state: typeof reading === 'string' ? reading : (reading[kind] ?? 'unsupported'),
      })),
    [reading],
  );
  return { perms, recheckPerms };
}

export const PERM_TONE: Record<PermRow['state'], VisualStateKey> = {
  granted: 'ok',
  denied: 'broken',
  notDetermined: 'waiting',
  unsupported: 'stopped',
  loading: 'idle',
  unread: 'idle',
};
