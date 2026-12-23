import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DRAG_GRANTS, type DragGrantKind, type PermissionKind } from '../../../../protocol/ui-bridge/shell.mts';
import { getBridge } from '../../bridge';
import { asksForNotifications, systemSettingsText } from '../../bridge/platformText';
import i18next from '../../i18n';
import { Btn, StatusTag } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { useSettings } from './ctx';
import { PERM_TONE, permTip, permUsers, unconfirmed, type PermRow } from './perms';
import { usePluginsOn } from './registry';
import { SetRow } from './SetRow';
import styles from './groups.module.css';

const stateText = (s: PermRow['state']) => (s === 'loading' || s === 'unread' ? i18next.t(`settingsGroups:act.permState.${s}`) : i18next.t(`settings:perms.state.${s}`));

/** Kinds whose system prompt only shows on request. */
const ASKABLE: ReadonlySet<PermissionKind> = new Set(['microphone', 'inputMonitoring', 'automation', 'browserAutomation', 'notifications']);

/** Kinds whose System Settings list takes the app dragged in (`permissions.guide`). */
const DRAG_KINDS: ReadonlySet<PermissionKind> = new Set(DRAG_GRANTS);

/** One system permission: its state, 请求授权, 打开系统设置 and 重新检测. `guide`: the first-run guide's row, whose narrow column shows
 *  打开系统设置 only once asked (macOS can still answer 未决定 after its prompt) and whose window reads the state again by itself. */
export function PermissionRow({ p, guide = false }: { p: PermRow; guide?: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'onboarding']);
  const { model, caps, recheckPerms } = useSettings();
  const { plugins } = usePluginsOn();
  const bridge = getBridge();
  /** 打开系统设置, where the drag card flies from. */
  const goBtn = useRef<HTMLButtonElement>(null);
  const [asked, setAsked] = useState(false);
  const [asking, setAsking] = useState(false);
  const features = p.features.join(t('shared.listSep'));

  const openSettings = async () => {
    try {
      if (goBtn.current && DRAG_KINDS.has(p.kind)) {
        const r = goBtn.current.getBoundingClientRect();
        const s = await bridge.permissions.guide(p.kind as DragGrantKind, { x: window.screenX + r.left, y: window.screenY + r.top, width: r.width, height: r.height });
        if (s === 'granted') return void (await recheck());
        await recheckPerms(p.kind);
      } else await bridge.permissions.openSettings(p.kind);
      const names = { name: p.label, settings: systemSettingsText() };
      model.notify({ message: guide ? t('onboarding:perm.opened', names) : t('act.perm.openedSettings', names), persistent: true });
    } catch {
      model.notify({ message: t('act.perm.openFailed', { name: p.label, settings: systemSettingsText() }), severity: 'danger', persistent: true });
    }
  };
  const recheck = async () => {
    const s = await recheckPerms(p.kind);
    if (s === 'granted') model.notify({ message: t('act.perm.granted', { name: p.label, features }), severity: 'success' });
    else model.notify({ message: s ? t('act.perm.stateNow', { name: p.label, state: stateText(s) }) : t('act.perm.stateUnread', { name: p.label }), severity: 'warning', persistent: true });
  };
  const ask = async () => {
    setAsked(true);
    setAsking(true);
    let s;
    try {
      s = await bridge.permissions.request(p.kind);
    } catch {
      return model.notify({ message: t('act.perm.cantAsk', { name: p.label, settings: systemSettingsText() }), severity: 'warning', persistent: true });
    } finally {
      setAsking(false);
    }
    await recheckPerms(p.kind);
    if (s === 'granted') model.notify({ message: t('act.perm.granted', { name: p.label, features }), severity: 'success' });
    // Terminal answers only while it runs, and the system lists it under the app only after that.
    else if (s === 'notDetermined' && p.kind === 'automation') model.notify({ message: t('act.perm.terminalMissing'), severity: 'warning', persistent: true });
    else if (s === 'notDetermined' && p.kind === 'browserAutomation') model.notify({ message: t('act.perm.browserMissing'), severity: 'warning', persistent: true });
    // No prompt came up, or it was refused: the switch is in system settings.
    else await openSettings();
  };

  const ok = p.state === 'granted';
  const known = p.state !== 'loading' && p.state !== 'unread';
  const askable = p.state === 'notDetermined' && ASKABLE.has(p.kind) && (p.kind !== 'notifications' || asksForNotifications()) && !(guide && asked);
  const users = (needed = false) => permUsers(p.kind, plugins, model.value('sysnotify') === true, needed);
  const by = users();
  const used = by.length > 0 && t('act.perm.usedFor', { features: by.join(t('shared.listSep')) });
  const [state, text] = unconfirmed(p) ? (['waiting', t('act.perm.notConfirmed')] as const) : ([PERM_TONE[p.state], stateText(p.state)] as const);
  return (
    <SetRow
      id={p.kind}
      title={p.label}
      indent={guide}
      desc={guide ? undefined : used || <span className={styles.t3}>{i18next.t('settings:perms.noFeature')}</span>}
      info={[guide && used, permTip(p.kind)].filter(Boolean).join(' │ ')}
      control={
        <>
          {guide ? <StatusLamp size="sm" state={state} label={text} /> : <StatusTag state={ok || !known || users(true).length > 0 ? state : 'idle'} label={text} />}
          {askable && <Btn loading={asking} onClick={() => void ask()}>{t('act.perm.request')}</Btn>}
          {known && !ok && !(guide && askable) && (
            <Btn go disabled={!caps.systemSettings} disabledReason={t('act.perm.noJump')} ref={goBtn} onClick={() => void openSettings()}>
              {t('act.perm.openSettings')}
            </Btn>
          )}
          {!ok && p.state !== 'loading' && !(guide && known) && <Btn onClick={() => void recheck()}>{t('shared.recheck')}</Btn>}
        </>
      }
    />
  );
}
