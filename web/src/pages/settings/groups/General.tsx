import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import type { PluginId } from '../../../shell/plugins';
import { hotkeyText } from '../../../bridge/platformText';
import { Btn, Fold, RadioDot, RadioDotGroup, Switch } from '../../../ui';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { REPLY_LANGUAGE } from '../fields';
import { optionsOf } from '../native';
import { labelOf, usePluginsOn, useRowShown } from '../registry';
import { ModMark, SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import { NetworkSection } from './Network';
import band from '../band.module.css';
import styles from '../groups.module.css';
import rows from '../rows.module.css';

const NOTIFY = ['n_done', 'n_appr', 'n_err', 'n_brief', 'n_remind'] as const;

/** The kinds only a plug-in raises: 待批准 comes from /approvals, 出错 from failed sessions and tasks; the others also come from the
 *  focus timer, progress and usage notices and reminders. */
const NOTIFY_SOURCE: Partial<Record<(typeof NOTIFY)[number], readonly PluginId[]>> = {
  n_appr: ['coding_sessions', 'personal_agent', 'external_access'],
  n_err: ['coding_sessions', 'personal_agent'],
};

/** 通用: how the app's own windows look (外观), the reply language, how the character shows on the desktop, the login item, the
 *  proxy (网络), and how notices reach you. */
export function GeneralGroup() {
  const { t } = useTranslation(['settingsGroups', 'settings', 'common']);
  const { model, ro, native, perms, recheckPerms, item, hl } = useSettings();
  const c = useControls();
  const shown = useRowShown();
  const { plugins } = usePluginsOn();
  const bridge = getBridge();
  const windows = bridge.platform === 'windows';
  const [desktopShortcut, setDesktopShortcut] = useState<boolean | null>(null);
  const [changingShortcut, setChangingShortcut] = useState(false);
  useEffect(() => {
    if (!windows) return;
    let active = true;
    void bridge.settings.desktopShortcut().then((enabled) => {
      if (active) setDesktopShortcut(enabled);
    }).catch(() => {
      if (active) setDesktopShortcut(null);
    });
    return () => { active = false; };
  }, [bridge, windows]);
  async function changeDesktopShortcut(on: boolean) {
    setChangingShortcut(true);
    try {
      setDesktopShortcut(await bridge.settings.desktopShortcut(on));
    } catch {
      model.notify({ message: t('general.shortcutFailed'), severity: 'warning' });
    } finally {
      setChangingShortcut(false);
    }
  }
  const notifyLevels = optionsOf(native?.rows.n_done);
  // A kind whose sources are all off is one count under the matrix, unless search or a link lands on it.
  const sourceOff = (id: (typeof NOTIFY)[number]) => NOTIFY_SOURCE[id]?.every((p) => !plugins[p]) === true && item !== id;
  const kinds = NOTIFY.filter((id) => shown(id) && !sourceOff(id));
  const kindsOff = NOTIFY.filter((id) => shown(id) && sourceOff(id)).length;
  const levels = new Set(kinds.map((id) => model.value(id)));
  const oneLevel = levels.size === 1 ? notifyLevels.find((o) => levels.has(o.value)) : undefined;
  const notifySummary = oneLevel ? t('notifyTable.same', { level: oneLevel.label }) : t('notifyTable.mixed');
  const notifyLanded = (NOTIFY as readonly (string | null)[]).includes(item);
  // The shell's reason when this system draws no window glass: the row then offers 不透明 only.
  const noGlass = native?.statuses.winBg;
  const opaque = optionsOf(native?.rows.winBg).filter((o) => o.value === 'opaque');
  const glass = model.value('winBg') === 'glass';
  const hkHide = String(model.value('hk_hide') ?? native?.rows.hk_hide?.default ?? '');
  const capHideDesc = windows
    ? t('general.capHide.windows')
    : hkHide ? t('general.capHide.macKey', { key: hotkeyText(hkHide) }) : t('general.capHide.mac');
  return (
    <>
      <SetSection title={t('general.appearance')}>
        <SetRow id="appTheme" title={labelOf('appTheme')} desc={t('general.appTheme.desc')} info={t('general.appTheme.info')} control={c.seg('appTheme')} />
        <SetRow
          id="winBg"
          title={labelOf('winBg')}
          desc={noGlass ?? t('general.winBg.desc')}
          info={windows ? t('general.winBg.infoWindows') : t('general.winBg.infoMac')}
          disabled={noGlass != null}
          disabledReason={noGlass}
          control={c.seg('winBg', noGlass != null ? opaque : undefined, noGlass != null)}
        />
        <SetRow
          id="glassAlpha"
          title={labelOf('glassAlpha')}
          desc={t('general.glassAlpha.desc')}
          info={t('general.glassAlpha.info')}
          disabled={!glass}
          disabledReason={t('general.glassAlpha.disabled')}
          control={c.slider('glassAlpha', !glass)}
        />
        <SetRow
          id="reduceMotion"
          title={labelOf('reduceMotion')}
          desc={t('general.reduceMotion.desc')}
          info={windows ? t('general.reduceMotion.infoWindows') : t('general.reduceMotion.infoMac')}
          control={c.seg('reduceMotion')}
        />
        <SetRow id="uiZoom" title={labelOf('uiZoom')} desc={t('general.uiZoom.desc')} info={t('general.uiZoom.info')} control={c.slider('uiZoom')} />
      </SetSection>

      <SetSection title={t('general.language')}>
        <SetRow id="uiLang" title={labelOf('uiLang')} desc={t('settings:general.uiLang.desc')} info={t('settings:general.uiLang.info')} control={c.select('uiLang')} />
        <SetRow
          id="replyLang"
          title={labelOf('replyLang')}
          desc={t('general.replyLang.desc')}
          info={t('general.replyLang.info')}
          control={c.select('replyLang', REPLY_LANGUAGE)}
        />
      </SetSection>

      <SetSection title={t('general.desktop')}>
        <SetRow id="capHide" title={labelOf('capHide')} desc={capHideDesc} control={c.toggle('capHide', labelOf('capHide'))} />
        <SetRow id="switchTitle" title={labelOf('switchTitle')} desc={t('general.switchTitleDesc')} control={c.toggle('switchTitle')} />
      </SetSection>

      <SetSection title={t('general.startup')}>
        <SetRow
          id="login"
          title={labelOf('login')}
          desc={
            native?.statuses.login ??
            (model.value('login') === true
              ? windows
                ? t('general.login.onWindows')
                : t('general.login.onMac')
              : t('common:status.off'))
          }
          control={c.toggle('login')}
        />
        {desktopShortcut !== null && (
          <SetRow id="desktopShortcut" title={labelOf('desktopShortcut')} desc={t('general.desktopShortcut.desc')}
            control={<Switch checked={desktopShortcut} label={t('general.desktopShortcut.label')} disabled={ro || changingShortcut}
              onChange={(on) => void changeDesktopShortcut(on)} />} />
        )}
      </SetSection>

      <NetworkSection />

      <SetSection title={t('general.notifications')}>
        <Slab id="n_done" title={t('notifyTable.title')} desc={notifySummary}>
          <Fold label={t('general.notifyAll')} count={kinds.length} autoOpen={notifyLanded}>
            {/* One radio group per kind; each dot's name carries its column's level, so the head is not read out. */}
            <div className={styles.mx} role="group" aria-label={t('general.notifyAll')}>
              <span className={styles.mxHead} aria-hidden="true">
                <span />
                {notifyLevels.map((o) => (
                  <span key={o.value}>{o.label}</span>
                ))}
              </span>
              {kinds.map((id) => {
                const label = t(`general.notify.${id}.label`);
                const note = t(`general.notify.${id}.note`);
                const value = model.value(id);
                const known = notifyLevels.some((o) => o.value === value);
                const def = native?.rows[id]?.default;
                return (
                  <RadioDotGroup key={id} label={label} id={id === 'n_done' ? undefined : `set-${id}`} className={styles.mxRow} data-row={id}>
                    <span className={[styles.mxK, hl === id && rows.hl].filter(Boolean).join(' ')}>
                      {label}
                      <small>{note}</small>
                      {def !== undefined && value !== def && <ModMark label={label} disabled={ro} onReset={() => model.set(id, def)} />}
                    </span>
                    {notifyLevels.map((o, i) => (
                      <span key={o.value} className={styles.mxCell}>
                        <RadioDot
                          label={t('general.notifyCell', { kind: label, level: o.label })}
                          checked={value === o.value}
                          tabStop={known ? value === o.value : i === 0}
                          disabled={ro}
                          onSelect={() => model.set(id, o.value)}
                        />
                      </span>
                    ))}
                  </RadioDotGroup>
                );
              })}
            </div>
            {kindsOff > 0 && <div className={band.fold}>{t('settings:fold.notify', { count: kindsOff })}</div>}
          </Fold>
        </Slab>
        <SetRow
          id="sysnotify"
          title={labelOf('sysnotify')}
          desc={t('general.sysnotifyDesc')}
          control={<Switch checked={model.value('sysnotify') === true} label={labelOf('sysnotify')} disabled={ro} onChange={(on) => void sysNotify(on)} />}
        />
        <SetRow
          id="testcard"
          title={labelOf('testcard')}
          desc={t('general.testcardDesc')}
          control={
            <>
              <Btn onClick={() => void testCard('test_approval_card', 'testApproval')}>{t('general.testApproval.button')}</Btn>
              <Btn onClick={() => void testCard('test_announcement', 'testMessage')}>{t('general.testMessage.button')}</Btn>
            </>
          }
        />
      </SetSection>
    </>
  );
  /** Turning it on asks for the notification grant once, which also lists the app in the system's notification settings. */
  async function sysNotify(on: boolean) {
    model.set('sysnotify', on);
    if (!on || perms.find((p) => p.kind === 'notifications')?.state !== 'notDetermined') return;
    try {
      await bridge.permissions.request('notifications');
    } catch {
      return model.notify({ message: t('act.perm.cantAsk', { name: labelOf('sysnotify') }), severity: 'warning' });
    }
    await recheckPerms('notifications');
  }
  async function testCard(action: 'test_approval_card' | 'test_announcement', what: 'testApproval' | 'testMessage') {
    try {
      await bridge.app.action(action);
      model.notify({ message: t(`general.${what}.shown`) });
    } catch (e) {
      const detail = (e as { detail?: string } | null)?.detail;
      model.notify({ message: detail || t(`general.${what}.failed`), severity: 'warning' });
    }
  }
}
