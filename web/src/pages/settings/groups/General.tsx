import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { bridgeFailure, codeText } from '../../../domain/errorText';
import { capHideText, hasDesktopShortcut, loginOnText, reduceMotionInfoText, systemSettingsText, winBgInfoText } from '../../../bridge/platformText';
import { RadioDot, RadioDotGroup, Switch } from '../../../ui';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { REPLY_LANGUAGE } from '../fields';
import { optionsOf } from '../native';
import { labelOf, usePluginsOn, useRowShown } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import type { PluginId } from '../../../../../protocol/plugins/plugins.generated.mts';
import band from '../band.module.css';
import styles from '../groups.module.css';
import rows from '../rows.module.css';

const NOTIFY = ['n_done', 'n_appr', 'n_err', 'n_brief', 'n_remind'] as const;

/** Two segments whose labels run past two characters (跟随系统 | 开, 磨砂 | 不透明) are 150 wide (.g-seg width:150px). */
const SEG_2 = 150;

/** The kinds only a plug-in raises: 待批准 comes from /approvals, 出错 from failed sessions and tasks; the others also come from the
 *  focus timer, progress and usage notices and reminders. */
const NOTIFY_SOURCE: Partial<Record<(typeof NOTIFY)[number], readonly PluginId[]>> = {
  n_appr: ['coding_sessions', 'personal_agent', 'external_access'],
  n_err: ['coding_sessions', 'personal_agent'],
};

/** 通用: how the app's own windows look (外观), the reply language, how the character shows on the desktop, the login item and how
 *  notices reach you. */
export function GeneralGroup() {
  const { t } = useTranslation(['settingsGroups', 'settings', 'common']);
  const { model, ro, native, perms, recheckPerms, item, hl, caps } = useSettings();
  const c = useControls();
  const shown = useRowShown();
  const { plugins } = usePluginsOn();
  const bridge = getBridge();
  const shortcutRow = caps.desktopShortcut ?? hasDesktopShortcut();
  const [desktopShortcut, setDesktopShortcut] = useState<boolean | null>(null);
  const [changingShortcut, setChangingShortcut] = useState(false);
  const [shortcutUnread, setShortcutUnread] = useState<string | null>(null);
  useEffect(() => {
    if (!shortcutRow) return;
    let active = true;
    void bridge.settings.desktopShortcut().then((enabled) => {
      if (active) setDesktopShortcut(enabled);
    }).catch((error: unknown) => {
      console.error('settings: desktop shortcut read failed', error);
      if (!active) return;
      setDesktopShortcut(null);
      setShortcutUnread(codeText(bridgeFailure(error).code) ?? t('shared.unknownReason'));
    });
    return () => { active = false; };
  }, [bridge, shortcutRow]);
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
  // The shell's reason when this system draws no window glass: the row then offers 不透明 only.
  const noGlass = native?.statuses.winBg;
  const opaque = optionsOf(native?.rows.winBg).filter((o) => o.value === 'opaque');
  const glass = model.value('winBg') === 'glass';
  const hkHide = String(model.value('hk_hide') ?? native?.rows.hk_hide?.default ?? '');
  return (
    <>
      <SetSection title={t('general.appearance')}>
        <SetRow id="appTheme" title={labelOf('appTheme')} desc={t('general.appTheme.desc')} info={t('general.appTheme.info')} control={c.seg('appTheme')} />
        <SetRow
          id="winBg"
          title={labelOf('winBg')}
          subtitle={t('general.winBg.subtitle')}
          desc={noGlass ?? t('general.winBg.desc')}
          info={winBgInfoText()}
          disabled={noGlass != null}
          disabledReason={noGlass}
          control={c.seg('winBg', noGlass != null ? opaque : undefined, noGlass != null, undefined, SEG_2)}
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
        <SetRow id="uiZoom" title={labelOf('uiZoom')} desc={t('general.uiZoom.desc')} info={t('general.uiZoom.info')} control={c.slider('uiZoom')} />
        <SetRow
          id="reduceMotion"
          title={labelOf('reduceMotion')}
          subtitle={t('general.reduceMotion.subtitle')}
          desc={t('general.reduceMotion.desc')}
          info={reduceMotionInfoText()}
          control={c.seg('reduceMotion', undefined, undefined, undefined, SEG_2)}
        />
      </SetSection>

      <SetSection title={t('general.language')}>
        <SetRow id="uiLang" title={labelOf('uiLang')} desc={t('settings:general.uiLang.desc')} info={t('settings:general.uiLang.info')} control={c.select('uiLang')} />
        <SetRow
          id="replyLang"
          title={labelOf('replyLang')}
          subtitle={t('general.replyLang.subtitle')}
          desc={t('general.replyLang.desc')}
          info={t('general.replyLang.info')}
          control={c.select('replyLang', REPLY_LANGUAGE)}
        />
      </SetSection>

      <SetSection title={t('general.desktop')}>
        <SetRow id="capHide" title={labelOf('capHide')} subtitle={t('general.capHide.subtitle')} desc={t('general.capHide.desc')} info={capHideText(hkHide)} control={c.toggle('capHide', labelOf('capHide'))} />
        <SetRow id="switchTitle" title={labelOf('switchTitle')} desc={t('general.switchTitleDesc')} info={t('general.switchTitleInfo')} control={c.toggle('switchTitle')} />
      </SetSection>

      <SetSection title={t('general.startup')}>
        <SetRow
          id="login"
          title={labelOf('login')}
          subtitle={native?.statuses.login}
          desc={t('general.login.desc')}
          info={model.vals.login === true ? loginOnText() : undefined}
          control={c.toggle('login')}
        />
        {(desktopShortcut !== null || shortcutUnread !== null) && (
          <SetRow id="desktopShortcut" title={labelOf('desktopShortcut')}
            desc={shortcutUnread !== null ? t('general.desktopShortcut.readFailed', { reason: shortcutUnread }) : t('general.desktopShortcut.desc')}
            descTone={shortcutUnread !== null ? 'bad' : undefined}
            control={<Switch checked={desktopShortcut === true} label={t('general.desktopShortcut.label')} disabled={ro || changingShortcut || desktopShortcut === null}
              onChange={(on) => void changeDesktopShortcut(on)} />} />
        )}
      </SetSection>

      <SetSection title={t('general.notifications')}>
        <Slab id="n_done" label={t('notifyTable.title')}>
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
              return (
                <RadioDotGroup key={id} label={label} id={id === 'n_done' ? undefined : `set-${id}`} className={styles.mxRow} data-row={id}>
                  <span className={[styles.mxK, hl === id && rows.hl].filter(Boolean).join(' ')}>
                    {label}
                    <small>{note}</small>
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
        </Slab>
        <SetRow
          id="sysnotify"
          title={labelOf('sysnotify')}
          desc={t('general.sysnotifyDesc')}
          control={<Switch checked={model.value('sysnotify') === true} label={labelOf('sysnotify')} disabled={ro} onChange={(on) => void sysNotify(on)} />}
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
      return model.notify({ message: t('act.perm.cantAsk', { name: labelOf('sysnotify'), settings: systemSettingsText() }), severity: 'warning' });
    }
    await recheckPerms('notifications');
  }
}
