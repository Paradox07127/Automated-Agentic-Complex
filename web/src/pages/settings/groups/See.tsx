import { useRef } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { asksForNotifications, systemSettingsText } from '../../../bridge/platformText';
import type { VisualStateKey } from '../../../domain/states';
import i18next from '../../../i18n';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { FeatureJumpRow } from '../FeatureJumpRow';
import { Btn, Fold, StatusTag } from '../../../ui';
import { OutboundPlate } from '../Outbound';
import { PERM_TIP, permUsers, unconfirmed, type PermRow } from '../perms';
import { labelOf, usePluginsOn } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { DataSections } from './Data';
import type { DragGrantKind, PermissionKind } from '../../../../../protocol/ui-bridge/shell.mts';
import styles from '../groups.module.css';

/** This launch's redaction counts, on the masking row under its title. */
function Redactions({ items }: { items: Array<{ label: string; count: number }> }) {
  return (
    <>
      {items.map((r, i) => (
        <span key={r.label}>
          {i > 0 && ' │ '}
          {r.label} <span className="num">{r.count}</span>
        </span>
      ))}
    </>
  );
}

/** 隐私与数据: what leaves the machine, redaction and exclusions, the system permissions, then the local data (retention and deletion). */
export function SeeGroup() {
  const { t } = useTranslation('settingsGroups');
  const { diag, item, hl, perms } = useSettings();
  const c = useControls();

  return (
    <>
      <OutboundPlate />

      <SetSection title={t('see.maskSection')} info={t('see.maskInfo')}>
        {/* The coarse beat reads it with 屏幕感知 off too: no band holds it. */}
        <SetRow id="keys" title={labelOf('keys')} desc={t('see.keysDesc')} control={c.toggle('keys')} />
        <SetRow
          id="mask"
          title={labelOf('mask')}
          // The two-line foot that shows a row's description on the page has no room left for the counts.
          subtitle={diag.redactions ? <Trans t={t} i18nKey="see.masked" components={{ list: <Redactions items={diag.redactions} /> }} /> : undefined}
          desc={t('see.maskDesc')}
          control={c.toggle('mask', labelOf('mask'))}
        />
        <FeatureJumpRow plugin="screen_awareness" id="feature-screen_awareness-exclude" title={labelOf('exclude')} desc={i18next.t('settings:featureBoard.jump.excludeDesc')} />
      </SetSection>

      <PermSection open={[item, hl].some((x) => x != null && perms.some((p) => p.kind === x))} />

      <DataSections />
    </>
  );
}

const STATE: Record<PermRow['state'], VisualStateKey> = {
  granted: 'ok',
  denied: 'broken',
  notDetermined: 'waiting',
  unsupported: 'stopped',
  loading: 'idle',
  unread: 'idle',
};

/** 已允许 / 未允许 / 未询问 / 此系统不需要, and the shell's read in progress or failed. */
const stateText = (s: PermRow['state']) => (s === 'loading' || s === 'unread' ? i18next.t(`settingsGroups:act.permState.${s}`) : i18next.t(`settings:perms.state.${s}`));

/** Kinds whose system prompt only shows on request; 去系统设置 stays beside 允许, since a request can come back unanswered or be ignored after a refusal. */
const ASKABLE: ReadonlySet<PermissionKind> = new Set(['microphone', 'inputMonitoring', 'automation', 'browserAutomation', 'notifications']);

/** Kinds whose System Settings list takes the app dragged in (`permissions.guide`). */
const DRAG_KINDS: ReadonlySet<PermissionKind> = new Set(['accessibility', 'screenRecording', 'inputMonitoring']);

/** 系统权限: one summary line, then a fold with a row per permission, the features that are on and use it, its fix path and a re-check;
 *  open while one a feature that is on needs is missing. One no feature that is on uses is listed greyed, without a warning tone. */
function PermSection({ open: linked }: { open: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const { model, caps, perms, recheckPerms } = useSettings();
  const { plugins } = usePluginsOn();
  const users = (p: PermRow, needed = false) => permUsers(p.kind, plugins, model.value('sysnotify') === true, needed);
  const needed = (p: PermRow) => users(p, true).length > 0;
  const features = (p: PermRow) => p.features.join(t('shared.listSep'));
  const bridge = getBridge();
  /** Each row's 打开系统设置, where the guide's card flies from. */
  const goBtns = useRef(new Map<PermissionKind, HTMLButtonElement>()).current;
  const known = perms.filter((p) => p.state !== 'loading' && p.state !== 'unread' && p.state !== 'unsupported');
  const granted = known.filter((p) => p.state === 'granted').length;
  const missing = known.filter((p) => p.state !== 'granted' && needed(p));
  const reading = perms.some((p) => p.state === 'loading');
  const unread = perms.some((p) => p.state === 'unread');
  // A kind this system has not got is not listed (Windows asks for the microphone and notifications only).
  const rows = perms.filter((p) => p.state !== 'unsupported');

  const openSettings = async (p: PermRow, from?: HTMLElement) => {
    try {
      // A list that takes a dragged app: the card with the app flies from the button to System Settings' window.
      if (from && DRAG_KINDS.has(p.kind)) {
        const r = from.getBoundingClientRect();
        const s = await bridge.permissions.guide(p.kind as DragGrantKind, { x: window.screenX + r.left, y: window.screenY + r.top, width: r.width, height: r.height });
        if (s === 'granted') return void (await recheck(p));
        await recheckPerms(p.kind);
      } else await bridge.permissions.openSettings(p.kind);
      model.notify({ message: t('act.perm.openedSettings', { name: p.label, settings: systemSettingsText() }), persistent: true });
    } catch {
      model.notify({ message: t('act.perm.openFailed', { name: p.label, settings: systemSettingsText() }), severity: 'danger', persistent: true });
    }
  };
  const recheck = async (p: PermRow) => {
    const s = await recheckPerms(p.kind);
    if (s === 'granted') model.notify({ message: t('act.perm.granted', { name: p.label, features: features(p) }), severity: 'success' });
    else model.notify({ message: s ? t('act.perm.stateNow', { name: p.label, state: stateText(s) }) : t('act.perm.stateUnread', { name: p.label }), severity: 'warning', persistent: true });
  };
  const ask = async (p: PermRow) => {
    let s;
    try {
      s = await bridge.permissions.request(p.kind);
    } catch {
      return model.notify({ message: t('act.perm.cantAsk', { name: p.label, settings: systemSettingsText() }), severity: 'warning', persistent: true });
    }
    await recheckPerms(p.kind);
    if (s === 'granted') model.notify({ message: t('act.perm.granted', { name: p.label, features: features(p) }), severity: 'success' });
    // Terminal answers only while it runs, and the system lists it under the app only after that.
    else if (s === 'notDetermined' && p.kind === 'automation') model.notify({ message: t('act.perm.terminalMissing'), severity: 'warning', persistent: true });
    else if (s === 'notDetermined' && p.kind === 'browserAutomation') model.notify({ message: t('act.perm.browserMissing'), severity: 'warning', persistent: true });
    // No prompt came up, or it was refused: the switch is in system settings.
    else await openSettings(p, goBtns.get(p.kind));
  };

  const summary = reading ? (
    <StatusTag state="idle" label={t('act.permState.loading')} />
  ) : unread ? (
    <StatusTag state="idle" label={t('act.permState.unread')} />
  ) : missing.length ? (
    <StatusTag state="waiting" label={t('act.perm.summary', { granted, missing: missing.length })} />
  ) : (
    <StatusTag state="ok" label={granted === known.length ? t('act.perm.allGranted') : i18next.t('settings:perms.neededGranted')} />
  );

  return (
    <SetSection title={t('act.perm.section')}>
      <SetRow
        id="perms"
        title={labelOf('perms')}
        desc={missing.length ? t('act.perm.missingDesc', { features: [...new Set(missing.flatMap((p) => users(p, true)))].join(t('shared.listSep')) }) : t('act.perm.desc')}
        descTone={missing.length ? 'attention' : undefined}
        control={summary}
      />
      <div className={styles.sub}>
        <Fold id="perm.list" label={t('act.perm.list')} count={rows.length} rows={rows.length} autoOpen={linked || missing.length > 0}>
          {rows.map((p) => {
            const ok = p.state === 'granted';
            const isKnown = p.state !== 'loading' && p.state !== 'unread';
            const askable = p.state === 'notDetermined' && ASKABLE.has(p.kind) && (p.kind !== 'notifications' || asksForNotifications());
            const [state, text] = unconfirmed(p) ? (['waiting', t('act.perm.notConfirmed')] as const) : [STATE[p.state], stateText(p.state)] as const;
            const tone = ok || !isKnown || needed(p) ? state : 'idle';
            const by = users(p);
            return (
              <SetRow
                key={p.kind}
                id={p.kind}
                title={p.label}
                desc={by.length ? t('act.perm.usedFor', { features: by.join(t('shared.listSep')) }) : <span className={styles.t3}>{i18next.t('settings:perms.noFeature')}</span>}
                // The tips explain macOS's grants; a kind this system does not ask for has none.
                info={p.state === 'unsupported' ? undefined : (PERM_TIP[p.kind] ?? p.purpose)}
                control={
                  <>
                    <StatusTag state={tone} label={text} />
                    {askable && <Btn onClick={() => void ask(p)}>{t('act.perm.request')}</Btn>}
                    {isKnown && !ok && p.state !== 'unsupported' && (
                      <Btn go disabled={!caps.systemSettings} disabledReason={t('act.perm.noJump')} ref={(el) => void (el ? goBtns.set(p.kind, el) : goBtns.delete(p.kind))} onClick={() => void openSettings(p, goBtns.get(p.kind))}>
                        {t('act.perm.openSettings')}
                      </Btn>
                    )}
                    {!ok && p.state !== 'loading' && p.state !== 'unsupported' && <Btn onClick={() => void recheck(p)}>{t('shared.recheck')}</Btn>}
                  </>
                }
              />
            );
          })}
        </Fold>
      </div>
    </SetSection>
  );
}
