import { useTranslation } from 'react-i18next';
import { getBridge, type PermissionKind } from '../../../bridge';
import type { VisualStateKey } from '../../../domain/states';
import { Band } from '../Band';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { Btn, Fold } from '../../../ui';
import { StatusLamp } from '../../../ui/game';
import { PERM_TIP, type PermRow } from '../perms';
import { labelOf } from '../registry';
import { ScopeList } from '../ScopeList';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import styles from '../groups.module.css';
import { WebAccessSection } from './WebAccess';

const STATE: Record<PermRow['state'], VisualStateKey> = {
  granted: 'ok',
  denied: 'broken',
  notDetermined: 'waiting',
  unsupported: 'stopped',
  loading: 'idle',
  unread: 'idle',
};

/** Kinds whose system prompt only shows on request; 去系统设置 stays beside 允许, since a request can come back unanswered or be ignored after a refusal. */
const ASKABLE: ReadonlySet<PermissionKind> = new Set(['microphone', 'inputMonitoring', 'automation', 'browserAutomation', 'notifications']);

/** 能力: whether she may ask you, the capabilities she can take on (each a band), and the system permissions they need. */
export function ActGroup() {
  const { t } = useTranslation('settingsGroups');
  const { model, item, hl, goRow } = useSettings();
  const c = useControls();
  return (
    <>
      <SetSection title={t('act.askSection')}>
        <SetRow
          id="k_ask"
          title={labelOf('k_ask')}
          desc={model.value('k_ask') === false ? t('act.ask.descOff') : t('act.ask.descOn')}
          info={t('act.ask.info')}
          control={c.toggle('k_ask', labelOf('k_ask'))}
        />
      </SetSection>

      <WebAccessSection />

      <SetSection title={t('act.featuresSection')}>
        <Band plugin="computer_use" />
        <Band plugin="personal_agent" fold={labelOf('scope')}>
          <ScopeList />
        </Band>
        <Band plugin="external_access" />
        <Band plugin="motion_generation" fold={t('act.motionService')}>
          <SetRow
            id="motionJump"
            title={t('act.motionService')}
            desc={t('act.motionServiceDesc')}
            indent
            control={
              <Btn go onClick={() => goRow('svc_motion', 'services')}>
                {t('shared.goConfigure')}
              </Btn>
            }
          />
        </Band>
        <Band plugin="motion_capture" fold={t('act.mocapService')}>
          <SetRow
            id="mocapJump"
            title={t('act.mocapService')}
            desc={t('act.mocapServiceDesc')}
            indent
            control={
              <Btn go onClick={() => goRow('svc_mocap', 'services')}>
                {t('shared.goConfigure')}
              </Btn>
            }
          />
        </Band>
      </SetSection>

      <PermSection open={[item, hl].some((x) => x != null && PERM_KINDS.has(x))} />
    </>
  );
}

const PERM_KINDS: ReadonlySet<string> = new Set(['screenRecording', 'accessibility', 'microphone', 'inputMonitoring', 'automation', 'browserAutomation', 'notifications']);

/** 系统权限: one summary line, then a fold with a row per permission, its fix path and a re-check; open while one is missing. */
function PermSection({ open: linked }: { open: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const { model, caps, perms, recheckPerms } = useSettings();
  const features = (p: PermRow) => p.features.join(t('shared.listSep'));
  const bridge = getBridge();
  const known = perms.filter((p) => p.state !== 'loading' && p.state !== 'unread' && p.state !== 'unsupported');
  const missing = known.filter((p) => p.state !== 'granted');
  const reading = perms.some((p) => p.state === 'loading');
  const unread = perms.some((p) => p.state === 'unread');

  const openSettings = async (p: PermRow) => {
    try {
      await bridge.permissions.openSettings(p.kind);
      model.notify({ message: t('act.perm.openedSettings', { name: p.label }), persistent: true });
    } catch {
      model.notify({ message: t('act.perm.openFailed', { name: p.label }), severity: 'danger', persistent: true });
    }
  };
  const recheck = async (p: PermRow) => {
    const s = await recheckPerms(p.kind);
    if (s === 'granted') model.notify({ message: t('act.perm.granted', { name: p.label, features: features(p) }), severity: 'success' });
    else model.notify({ message: s ? t('act.perm.stateNow', { name: p.label, state: t(`act.permState.${s}`) }) : t('act.perm.stateUnread', { name: p.label }), severity: 'warning', persistent: true });
  };
  const ask = async (p: PermRow) => {
    let s;
    try {
      s = await bridge.permissions.request(p.kind);
    } catch {
      return model.notify({ message: t('act.perm.cantAsk', { name: p.label }), severity: 'warning', persistent: true });
    }
    await recheckPerms(p.kind);
    if (s === 'granted') model.notify({ message: t('act.perm.granted', { name: p.label, features: features(p) }), severity: 'success' });
    // Terminal answers only while it runs, and the system lists it under the app only after that.
    else if (s === 'notDetermined' && p.kind === 'automation') model.notify({ message: t('act.perm.terminalMissing'), severity: 'warning', persistent: true });
    else if (s === 'notDetermined' && p.kind === 'browserAutomation') model.notify({ message: t('act.perm.browserMissing'), severity: 'warning', persistent: true });
    // No prompt came up, or it was refused: the switch is in system settings.
    else await openSettings(p);
  };

  const summary = reading ? (
    <StatusLamp size="sm" state="idle" label={t('act.permState.loading')} />
  ) : unread ? (
    <StatusLamp size="sm" state="idle" label={t('act.permState.unread')} />
  ) : missing.length ? (
    <StatusLamp size="sm" state="waiting" label={t('act.perm.summary', { granted: known.length - missing.length, missing: missing.length })} />
  ) : (
    <StatusLamp size="sm" state="ok" label={t('act.perm.allGranted')} />
  );

  return (
    <SetSection title={t('act.perm.section')} right={bridge.platform === 'windows' ? t('act.perm.platformOnly') : undefined}>
      <SetRow
        id="perms"
        title={labelOf('perms')}
        desc={missing.length ? t('act.perm.missingDesc', { features: missing.flatMap((p) => p.features).join(t('shared.listSep')) }) : t('act.perm.desc')}
        descTone={missing.length ? 'attention' : undefined}
        control={summary}
      />
      <div className={styles.sub}>
        <Fold id="perm.list" label={t('act.perm.list')} count={perms.length} rows={perms.length} autoOpen={linked || missing.length > 0}>
          {perms.map((p) => {
            const ok = p.state === 'granted';
            const isKnown = p.state !== 'loading' && p.state !== 'unread';
            const askable = p.state === 'notDetermined' && ASKABLE.has(p.kind);
            const [tone, text] = (p.kind === 'automation' || p.kind === 'browserAutomation') && p.state === 'notDetermined' ? (['waiting', t('act.perm.notConfirmed')] as const) : [STATE[p.state], t(`act.permState.${p.state}`)] as const;
            return (
              <SetRow
                key={p.kind}
                id={p.kind}
                title={p.label}
                desc={t('act.perm.usedFor', { features: features(p) })}
                info={PERM_TIP[p.kind] ?? p.purpose}
                control={
                  <>
                    <StatusLamp size="sm" state={tone} label={text} />
                    {askable && <Btn onClick={() => void ask(p)}>{t('act.perm.request')}</Btn>}
                    {isKnown && !ok && p.state !== 'unsupported' && (
                      <Btn go disabled={!caps.systemSettings} disabledReason={t('act.perm.noJump')} onClick={() => void openSettings(p)}>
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
