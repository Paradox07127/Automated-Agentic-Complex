import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type ComputerUseGrant, type ComputerUsePanel, type ComputerUseScope } from '../../bridge';
import { navRoute } from '../../shell/nav';
import type { VisualStateKey } from '../../domain/states';
import { Btn, IconBtn, Pill, Switch } from '../../ui';
import { PowerState, StatusLamp } from '../../ui/game';
import { useContentSize } from './hooks/useContentSize';
import styles from './ComputerUseRoot.module.css';

const SCOPES: ComputerUseScope[] = ['observation', 'text', 'image', 'control'];

const grantOf = (p: ComputerUsePanel, s: ComputerUseScope): ComputerUseGrant => p.permissions[s] ?? 'off';
const canRequest = (p: ComputerUsePanel, s: ComputerUseScope) =>
  !p.pendingGrants.includes(s) && ['off', 'allowed', 'systemPermissionRequired'].includes(grantOf(p, s));

/** The phase's lamp before its title. */
const LAMP: Record<ComputerUsePanel['phase'], VisualStateKey> = {
  disabled: 'stopped', ready: 'ok', waitingPermission: 'awaiting_approval', observing: 'running', executing: 'running',
  verifying: 'running', paused: 'paused', completed: 'ok', failed: 'failed',
};

/** One scope: its fixed name and a switch; pending or unavailable, the switch is off-limits with why. */
function Choice({ panel, scope }: { panel: ComputerUsePanel; scope: ComputerUseScope }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const title = t(`computerUse.scope.${scope}`);
  const grant = grantOf(panel, scope);
  const allowed = grant === 'allowed';
  const cu = getBridge().computerUse;
  return (
    <span className={styles.choice} data-testid={`computer-use-grant-${scope}`}>
      <span>{title}</span>
      <Switch size="compact" label={title} checked={allowed} disabled={!canRequest(panel, scope)}
        disabledReason={panel.pendingGrants.includes(scope) ? t('computerUse.confirming') : t(`computerUse.grant.${grant}`)}
        onChange={(on) => void (on ? cu.grant([scope], panel.challenge) : cu.revoke([scope], panel.challenge))} />
    </span>
  );
}

/** `stack.html#/computer`: the 电脑操作 panel. The shell places and shows it; the page only shows the
 *  host's state and asks through the buttons. */
export function ComputerUseRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLElement>(null);
  const noAutoId = useId();
  const [panel, setPanel] = useState<ComputerUsePanel | null>(null);
  useEffect(() => getBridge().computerUse.onPanel(setPanel), []);
  useContentSize(ref);
  const cu = getBridge().computerUse;
  const body = panel && (
    <>
      <div className={styles.head}>
        <span className={styles.lamp}>
          <StatusLamp size="sm" state={LAMP[panel.phase]} />
        </span>
        <h2 className={styles.title}>{t(`computerUse.phase.${panel.phase}`)}</h2>
        <IconBtn icon="chevd" size="sm" label={t('computerUse.collapse')} onClick={() => void cu.dismiss()} />
      </div>
      <p className={styles.action}>{panel.action}</p>
      {panel.scopeChips.length > 0 && (
        <ul className={styles.chips}>
          {panel.scopeChips.map((c, i) => (
            <li key={i}>
              <Pill tone="neutral">{c}</Pill>
            </li>
          ))}
        </ul>
      )}
      {panel.showsPermissionChoices && (
        <div className={styles.grid} role="group" aria-label={t('plugins:computer_use')} aria-describedby={noAutoId}>
          {SCOPES.map((s) => (
            <Choice key={s} panel={panel} scope={s} />
          ))}
          <span id={noAutoId} hidden>
            {t('computerUse.noAutoGrant')}
          </span>
        </div>
      )}
      <div className={styles.foot}>
        {panel.canResume && (
          <span data-testid="computer-use-resume">
            <Btn size="md" onClick={() => void cu.resume()}>
              {t('common:actions.continue')}
            </Btn>
          </span>
        )}
        <span data-testid="computer-use-stop" title={t('computerUse.stopNow')}>
          <Btn variant="danger" size="md" onClick={() => void cu.stop()}>
            {t('common:actions.stop')}
          </Btn>
        </span>
      </div>
    </>
  );
  return (
    <section ref={ref} className={styles.root} data-theme="dark" aria-label={t('computerUse.label')}>
      {panel?.phase === 'disabled' ? (
        <PowerState hud state="off" mode="block" title={t('plugins:computer_use')} reason={t('computerUse.offReason')}
          action={{ label: t('common:actions.goToSettings'), onClick: () => getBridge().window.openMain(navRoute({ page: 'settings', group: 'perm', item: 'plugins.computer_use' })) }}>
          {body}
        </PowerState>
      ) : (
        body
      )}
    </section>
  );
}
