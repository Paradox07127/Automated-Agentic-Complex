import ids from '../../../../../protocol/ids.json' with { type: 'json' };
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AppInfo, type SentReport } from '../../../bridge';
import { useBackendRecovering, useRuntimeSnapshot } from '../../../data/runtimeSnapshot';
import { openWeb } from '../../../features/help/open';
import i18next from '../../../i18n';
import { appAction, failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { Btn, Dialog, StatusTag } from '../../../ui';
import { Diamond } from '../../../ui/game';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { RowSource } from '../RowSource';
import { Slab } from '../Slab';
import { ComponentsSection, Progress, useComponents } from './Components';
import { ResetRow } from './Data';
import type { AppActionName } from '../../../../../protocol/ui-bridge/shell.mts';
import styles from '../groups.module.css';

export function AboutGroup() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, agentdOff, goPage } = useSettings();
  const c = useControls();
  const components = useComponents();
  const bridge = getBridge();
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [reports, setReports] = useState<SentReport[] | null>(null);
  const [reporting, setReporting] = useState(false);
  const runtime = useRuntimeSnapshot();
  const agentd = runtime?.processes.agentd, update = runtime?.update;
  const recovering = useBackendRecovering(agentdOff);
  useEffect(() => {
    // A failed read leaves the plate at「—」.
    void bridge.app.info().then(setInfo, () => {});
    void bridge.app.errorReports().then((r) => setReporting(r.available), () => {});
  }, [bridge]);
  const running = !agentdOff && agentd?.state === 'running';
  const act = (name: AppActionName, row: string, done: string | null, unsupported: string) => () =>
    appAction(model.notify, name, unsupported, (reason) => t('about.actionFailed', { action: labelOf(row), reason })).then((ok) => { if (ok && done !== null) model.notify({ message: done }); });

  return (
    <>
      <Slab id="ver" variant="plate" label={labelOf('ver')}>
        <div className={styles.kcard}>
          <span className={styles.big}>
            Agentic Complex
            <small className="num">{info ? `${info.version} │ ${info.buildGit}` : '—'}</small>
          </span>
          <span className={styles.meta}>
            <span>{info?.os ?? '—'}</span>
          </span>
          <Btn size="sm" icon="github" onClick={() => openWeb(ids.urls.update_repo)}>
            GitHub
          </Btn>
        </div>
      </Slab>
      <SetRow
        id="update"
        title={labelOf('update')}
        desc={t('about.update.desc')}
        state={update?.state === 'found' && <Diamond />}
        control={
          <>
            {c.toggle('update')}
            {update?.state === 'found' && (
              <Btn size="sm" variant="primary" onClick={act('download_update', 'update', null, t('about.update.unsupported'))}>
                {t('about.update.download', { version: update.version })}
              </Btn>
            )}
            {update?.state === 'downloading' && <Progress pct={Math.round(update.fraction * 100)} label={t('about.update.downloading', { version: update.version })} done={update.bytes && update.fraction * update.bytes} />}
            {update?.state === 'ready' && (
              <>
                <StatusTag state="waiting" label={t('about.update.nextLaunch', { version: update.version })} />
                <Btn size="sm" onClick={act('install_update', 'update', null, t('about.update.unsupported'))}>
                  {t('about.update.restartNow')}
                </Btn>
              </>
            )}
            {!update && <Btn size="sm" onClick={act('check_updates', 'update', null, t('about.update.unsupported'))}>
              {t('about.update.check')}
            </Btn>}
          </>
        }
      />
      <SetRow id="updateChannel" title={labelOf('updateChannel')} desc={t('about.updateChannel.desc')} indent control={c.choice('updateChannel')} />

      <RowSource of="agentd">
        <ComponentsSection c={components} />
      </RowSource>

      <SetSection title={t('about.troubleshooting')}>
        {reporting && <SetRow
          id="errorReports"
          title={labelOf('errorReports')}
          desc={t('about.errorReports.desc')}
          info={t('about.errorReports.info')}
          control={
            <>
              <Btn size="sm" onClick={() => void bridge.app.errorReports().then((r) => setReports(r.sent), (e: unknown) => model.notify({ message: failure(e).text, severity: 'danger' }))}>{t('about.errorReports.view')}</Btn>
              {c.toggle('errorReports')}
            </>
          }
        />}
        <SetRow id="copydiag" title={labelOf('copydiag')} desc={t('about.copyDiag.desc')} control={<Btn size="sm" onClick={act('copy_diagnostics', 'copydiag', i18next.t('features:fix.copied'), i18next.t('features:fix.copyUnsupported'))}>{t('common:actions.copy')}</Btn>} />
        <SetRow id="logdir" title={labelOf('logdir')} desc={i18next.t('settings:rowDesc.logdir')} control={<Btn size="sm" go onClick={act('reveal_logs', 'logdir', t('about.logDir.done'), t('about.logDir.unsupported'))}>{t('common:actions.open')}</Btn>} />
        <SetRow
          id="onb"
          title={labelOf('onb')}
          desc={i18next.t('settings:rowDesc.onb')}
          control={
            <Btn
              size="sm"
              go
              onClick={() =>
                model.ask({
                  title: t('about.onboarding.confirmTitle'),
                  confirmLabel: t('about.onboarding.start'),
                  onConfirm: act('open_onboarding', 'onb', t('about.onboarding.done'), t('about.onboarding.unsupported')),
                })
              }
            >
              {t('about.onboarding.start')}
            </Btn>
          }
        />
        <SetRow id="fonts" title={labelOf('fonts')} desc={t('about.fonts.desc')} info={t('about.fonts.note')} control={<span className={styles.meta}><span>HarmonyOS Sans SC</span><span>Material Symbols</span></span>} />
        <SetRow
          id="dev"
          title={labelOf('dev')}
          desc={t('about.dev.desc')}
          info={t('about.dev.info')}
          control={c.toggle('dev')}
        />
        <SetRow
          id="agentd"
          title={labelOf('agentd')}
          desc={i18next.t('settings:rowDesc.agentd')}
          control={
            <>
              <StatusTag state={running ? 'ok' : recovering ? 'waiting' : 'broken'} label={running ? (agentd?.pid ? t('about.agentd.runningPid', { pid: agentd.pid }) : t('common:status.running')) : t(recovering ? 'common:status.backendRecovering' : 'common:status.backendDown')} />
              {!recovering && (
                <Btn size="sm" go onClick={() => goPage({ page: 'diag', item: 'agentd' })}>
                  {t('about.agentd.goDiag')}
                </Btn>
              )}
            </>
          }
        />
        <SetRow id="devparams" title={labelOf('devparams')} desc={t('about.config.desc')} control={<Btn size="sm" go onClick={act('open_config', 'devparams', t('about.config.done'), t('about.config.unsupported'))}>{t('about.config.open')}</Btn>} />
        <ResetRow />
      </SetSection>
      <Dialog open={reports !== null} title={t('about.errorReports.sent')} onClose={() => setReports(null)}
        footer={<Btn variant="secondary" tail="close" onClick={() => setReports(null)}>{t('common:actions.close')}</Btn>}>
        {reports?.length === 0 && <p>{t('about.errorReports.none')}</p>}
        {reports?.map((r) => (
          <section key={`${r.at}${JSON.stringify(r.report)}`} className={styles.report}>
            <time dateTime={r.at}>{new Date(r.at).toLocaleString(i18next.language)}</time>
            <pre>{JSON.stringify(r.report, null, 2)}</pre>
          </section>
        ))}
      </Dialog>
    </>
  );
}
