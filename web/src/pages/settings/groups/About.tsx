import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AppActionName, type AppInfo, type ProcessState } from '../../../bridge';
import { setDevMode, useDevMode } from '../../../shell/devMode';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { Btn, Switch } from '../../../ui';
import { StatusLamp } from '../../../ui/game';
import { labelOf, useRowShown } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import styles from '../groups.module.css';

/** 关于: the version plate, update checks and troubleshooting (diagnostics, logs, first-run setup, licences, developer mode). */
export function AboutGroup() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, agentdOff, goPage } = useSettings();
  const c = useControls();
  const devMode = useDevMode();
  const shown = useRowShown();
  const bridge = getBridge();
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [agentd, setAgentd] = useState<ProcessState | null>(null);
  useEffect(() => {
    let live = true;
    void bridge.app.info().then((i) => live && setInfo(i));
    void bridge.supervisor.state().then((s) => live && setAgentd(s.agentd));
    // A restart from this page changes the PID.
    const off = bridge.app.onRuntime((s) => setAgentd(s.processes.agentd));
    return () => {
      live = false;
      off();
    };
  }, [bridge]);
  const running = !agentdOff && agentd?.state === 'running';
  const act = (name: AppActionName, done: string, unsupported: string) => () =>
    void bridge.app.action(name).then(
      () => model.notify({ message: done }),
      () => model.notify({ message: unsupported, severity: 'warning' }),
    );
  const version = info ? `Agentic Complex ${info.version} │ ${info.buildGit} │ ${info.os}` : '';
  const copyVersion = () =>
    void bridge.clipboard.writeText(version).then(
      () => model.notify({ message: t('about.versionCopied') }),
      () => model.notify({ message: t('about.copyFailed'), severity: 'warning' }),
    );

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
          <Btn disabled={!info} onClick={copyVersion}>
            {t('about.copyVersion')}
          </Btn>
        </div>
      </Slab>
      <SetRow
        id="update"
        title={labelOf('update')}
        desc={t('about.update.desc')}
        control={
          <>
            {c.toggle('update')}
            <Btn onClick={() => void bridge.app.action('check_updates').catch(() => model.notify({ message: t('about.update.unsupported'), severity: 'warning' }))}>
              {t('about.update.check')}
            </Btn>
          </>
        }
      />
      {model.value('update') === true && <SetRow id="updateChannel" title={labelOf('updateChannel')} desc={t('about.updateChannel.desc')} indent control={c.seg('updateChannel')} />}

      <SetSection title={t('about.troubleshooting')}>
        <SetRow id="copydiag" title={labelOf('copydiag')} desc={t('about.copyDiag.desc')} control={<Btn onClick={act('copy_diagnostics', t('about.copyDiag.done'), t('about.copyDiag.unsupported'))}>{t('common:actions.copy')}</Btn>} />
        <SetRow id="logdir" title={labelOf('logdir')} control={<Btn go onClick={act('reveal_logs', t('about.logDir.done'), t('about.logDir.unsupported'))}>{t('common:actions.open')}</Btn>} />
        <SetRow
          id="onb"
          title={labelOf('onb')}
          control={
            <Btn
              go
              onClick={() =>
                model.ask({
                  title: t('about.onboarding.confirmTitle'),
                  confirmLabel: t('about.onboarding.start'),
                  onConfirm: () =>
                    bridge.app.action('open_onboarding').then(
                      () => model.notify({ message: t('about.onboarding.done') }),
                      () => model.notify({ message: t('about.onboarding.unsupported'), severity: 'warning' }),
                    ),
                })
              }
            >
              {t('about.onboarding.start')}
            </Btn>
          }
        />
        <SetRow
          id="fonts"
          title={labelOf('fonts')}
          desc={t('about.fonts.desc')}
          control={
            <Btn
              go
              onClick={() =>
                model.ask({
                  title: t('about.fonts.title'),
                  note: t('about.fonts.note'),
                  confirmLabel: t('about.fonts.ok'),
                  onConfirm: () => {},
                })
              }
            >
              {t('common:actions.view')}
            </Btn>
          }
        />
        <SetRow
          id="dev"
          title={labelOf('dev')}
          desc={t('about.dev.desc')}
          info={t('about.dev.info')}
          control={<Switch checked={devMode} label={labelOf('dev')} onChange={setDevMode} />}
        />
        {shown('agentd') && (
          <SetRow
            id="agentd"
            title={labelOf('agentd')}
            control={
              <>
                <StatusLamp size="sm" state={running ? 'ok' : 'broken'} label={running ? (agentd?.pid ? t('about.agentd.runningPid', { pid: agentd.pid }) : t('common:status.running')) : t('common:status.notRunning')} />
                {running && (
                  <Btn go onClick={() => goPage({ page: 'diag' })}>
                    {t('about.agentd.goDiag')}
                  </Btn>
                )}
                <Btn loading={model.restarting} onClick={() => void model.restartBackend()}>
                  {t('common:actions.restartBackgroundService')}
                </Btn>
              </>
            }
          />
        )}
        <SetRow id="devparams" title={labelOf('devparams')} desc={t('about.config.desc')} control={<Btn go onClick={act('open_config', t('about.config.done'), t('about.config.unsupported'))}>{t('about.config.open')}</Btn>} />
      </SetSection>
    </>
  );
}
