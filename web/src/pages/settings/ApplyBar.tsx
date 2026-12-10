import { Trans, useTranslation } from 'react-i18next';
import { BottomBar } from '../../shell/BottomBar';
import { BottomBarSlot } from '../../shell/headerSlot';
import { Btn } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { useSettings } from './ctx';
import { labelOf } from './registry';
import { serviceOf } from './servicesDraft';
import styles from './ApplyBar.module.css';

/**
 * The page's line in the shell's bottom bar: drafts「未应用 N 项 [撤销] [应用]」; saved changes that wait for a backend restart,
 * each name opening its row in its group; the backend gone; the group's 恢复本页默认（N）. With none of these there is no bar.
 */
export function ApplyBar() {
  const { model, ro, agentdOff, goRow, pageReset } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const drafts = Object.keys(model.draft).length;
  // The service cards and the voice interface drafted with one save through the shell, which runs without agentd.
  const needsAgentd = Object.keys(model.draft).some((id) => !serviceOf(id) && id !== 'voiceProvider');
  const pending = Object.keys(model.pending);
  const waits = drafts > 0 || pending.length > 0;
  if (!waits && !agentdOff && !pageReset) return null;
  const status = (
    <>
      {pending.length > 0 && (
        <span className={styles.tip}>
          <StatusLamp state="waiting" size="sm" label="" />
          <Trans t={t} i18nKey="applyBar.pending" count={pending.length} components={{ num: <span className="num" /> }} />
          {pending.map((id, i) => (
            <span key={id}>
              {i > 0 && t('listSep')}
              <Btn variant="link" size="sm" onClick={() => goRow(id)}>
                {labelOf(id)}
              </Btn>
            </span>
          ))}
        </span>
      )}
      {drafts > 0 && (
        <span className={styles.tip}>
          <StatusLamp state="waiting" size="sm" label="" />
          <Trans t={t} i18nKey="applyBar.drafts" count={drafts} components={{ num: <span className="num" /> }} />
        </span>
      )}
      {!waits && agentdOff && (
        <span className={styles.tip}>
          <StatusLamp state="broken" size="sm" label={t('api.offline')} /> {t('applyBar.readOnly')}
        </span>
      )}
    </>
  );
  const actions = (
    <>
      {pageReset && (
        <Btn size="sm" disabled={pageReset.busy} disabledReason={t('applyBar.saving')} onClick={pageReset.run}>
          {t('applyBar.resetPage', { n: pageReset.n })}
        </Btn>
      )}
      {pending.length > 0 && (
        <Btn size="sm" variant={drafts ? 'ghost' : 'primary'} loading={model.restarting} disabled={agentdOff} disabledReason={t('applyBar.agentdDown')} onClick={() => void model.restartBackend()}>
          {t('applyBar.restartNow')}
        </Btn>
      )}
      {drafts > 0 && (
        <>
          <Btn size="sm" disabled={model.applying} disabledReason={t('applyBar.applying')} onClick={model.revertAll}>
            {t('common:actions.undo')}
          </Btn>
          <Btn size="sm" variant="primary" loading={model.applying} disabled={ro || (agentdOff && needsAgentd)} disabledReason={t('applyBar.agentdDown')} onClick={() => void model.applyAll()}>
            {t('common:actions.apply')}
          </Btn>
        </>
      )}
      {!waits && agentdOff && (
        <Btn size="sm" loading={model.restarting} onClick={() => void model.restartBackend()}>
          {t('common:actions.restartBackgroundService')}
        </Btn>
      )}
    </>
  );
  return (
    <BottomBarSlot>
      {/* The shell's bar is no landmark of its own; the region keeps this line named for screen readers. */}
      <div role="region" className={styles.bar} aria-label={waits ? t('applyBar.regionDrafts') : t('applyBar.regionPage')}>
        <BottomBar status={status} actions={actions} />
      </div>
    </BottomBarSlot>
  );
}
