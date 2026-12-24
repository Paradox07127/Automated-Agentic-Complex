import { useTranslation } from 'react-i18next';
import { Btn, Kbd, SRowFoot, StatusTag } from '../../ui';
import { FootBar } from '../../ui/game';
import { getBridge } from '../../bridge';
import { useBackendRecovering } from '../../data/runtimeSnapshot';
import { useSettings } from './ctx';
import { switchingText } from './flip';
import styles from './ApplyBar.module.css';

/** The page's foot; `features` draws the dark bar only while it has a state to show. `told`: the page's top says that agentd is away. */
export function ApplyBar({ features = false, told = false }: { features?: boolean; told?: boolean }) {
  const { model, agentdOff, pageReset: reset, goPage } = useSettings();
  const { t } = useTranslation(['settings', 'common', 'features']);
  const recovering = useBackendRecovering(agentdOff);
  const switching = model.restarting.length > 0 && (!agentdOff || recovering);
  const away = agentdOff && !switching && !told;
  const status = (
    <span className={styles.status} role="status">
      {switching && (
        <span className={styles.tip}>
          <StatusTag state="waiting" iconOnly />
          {switchingText(model)}
          {model.restartWaits.length > 0 && (
            <Btn variant="link" size="sm" onClick={() => void getBridge().supervisor.restart('agentd').catch(() => model.notify({ message: t('common:status.backendDown'), severity: 'danger' }))}>
              {t('applyBar.restartNow')}
            </Btn>
          )}
        </span>
      )}
      {away && (
        <span className={styles.tip}>
          <StatusTag state={recovering ? 'waiting' : 'broken'} label={t(recovering ? 'common:status.backendRecovering' : 'common:status.backendDown')} /> {t('applyBar.readOnly')}
        </span>
      )}
    </span>
  );
  const bar = (
    <div className={styles.bar}>
      {status}
      {away && !recovering && (
        <Btn size="sm" go onClick={() => goPage({ page: 'diag', item: 'agentd' })}>
          {t('features:fix.actions.open_diag')}
        </Btn>
      )}
    </div>
  );
  if (features && !switching) return null;
  if (features)
    return (
      // FootBar is dark in both themes, so what lies on it is drawn for a dark ground.
      <div className={styles.dark} data-theme="dark">
        <FootBar label={t('applyBar.regionPage')} hint={<SRowFoot />} actions={bar} />
      </div>
    );
  return (
    <div role="group" aria-label={t('applyBar.regionPage')} className={styles.foot}>
      {reset && (
        <Btn
          size="lg"
          go
          onClick={() => (reset.n === 0 ? model.notify({ message: t('applyBar.resetNone') }) : reset.run())}
        >
          {t('applyBar.resetPage')}
        </Btn>
      )}
      <SRowFoot />
      {bar}
      <Kbd variant="bar" items={[{ keys: ['ESC'], label: t('applyBar.back') }]} />
    </div>
  );
}
