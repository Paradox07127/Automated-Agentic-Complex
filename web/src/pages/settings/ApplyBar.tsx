import { Trans, useTranslation } from 'react-i18next';
import { Btn, SRowFoot, StatusTag } from '../../ui';
import { FootBar } from '../../ui/game';
import { useSettings } from './ctx';
import { labelOf } from './registry';
import { draftNeedsAgentd } from './servicesDraft';
import styles from './ApplyBar.module.css';

/**
 * The page's foot bar: the pointed or selected row's description (SRowFoot) at the left; at the right drafts「未应用 N 项 [撤销] [应用]」,
 * saved changes that wait for a backend restart, each name opening its row in its group, the backend gone, and the group's 恢复本页默认（N）.
 */
export function ApplyBar() {
  const { model, ro, agentdOff, goRow, pageReset } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const drafts = Object.keys(model.draft).length;
  const needsAgentd = draftNeedsAgentd(Object.keys(model.draft));
  const pending = Object.keys(model.pending);
  const waits = drafts > 0 || pending.length > 0;
  const status = (
    <span className={styles.status} role="status">
      {pending.length > 0 && (
        <span className={styles.tip}>
          <StatusTag state="waiting" iconOnly />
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
          <StatusTag state="waiting" iconOnly />
          <Trans t={t} i18nKey="applyBar.drafts" count={drafts} components={{ num: <span className="num" /> }} />
        </span>
      )}
      {!waits && agentdOff && (
        <span className={styles.tip}>
          <StatusTag state="broken" label={t('api.offline')} /> {t('applyBar.readOnly')}
        </span>
      )}
    </span>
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
          <Btn size="sm" variant="primary" loading={model.applying} disabled={ro || (agentdOff && needsAgentd)} disabledReason={agentdOff && needsAgentd ? t('applyBar.agentdDown') : t('page.nativeRo')} onClick={() => void model.applyAll()}>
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
    // Dark in both themes, as the shell's bottom bar it stands in for.
    <div className={styles.foot} data-theme="dark">
      <FootBar
        label={t('applyBar.regionPage')}
        hint={<SRowFoot />}
        actions={
          <div role={waits ? 'region' : undefined} aria-label={waits ? t('applyBar.regionDrafts') : undefined} className={styles.bar}>
            {status}
            {actions}
          </div>
        }
      />
    </div>
  );
}
