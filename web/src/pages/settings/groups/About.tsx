import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AppInfo } from '../../../bridge';
import { bridgeFailure, codeText } from '../../../domain/errorText';
import i18next from '../../../i18n';
import { setDevMode, useDevMode } from '../../../shell/devMode';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { Btn, StatusTag, Switch } from '../../../ui';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { RowSource } from '../RowSource';
import { Slab } from '../Slab';
import { ComponentsSection, useComponents } from './Components';
import { ResetRow } from './Data';
import type { AppActionName } from '../../../../../protocol/ui-bridge/shell.mts';
import styles from '../groups.module.css';

/** 关于: the version plate, update checks, the downloadable components, and troubleshooting (diagnostics, logs, first-run setup,
 *  licences, developer mode, 恢复默认设置). */
export function AboutGroup() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, agentdOff, goPage } = useSettings();
  const c = useControls();
  const components = useComponents();
  const devMode = useDevMode();
  const bridge = getBridge();
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [agentd, setAgentd] = useState<{ running: boolean; pid: number | null } | null>(null);
  useEffect(() => {
    let live = true;
    // A failed read leaves the plate at「—」and the row at not running.
    void bridge.app.info().then((i) => live && setInfo(i), () => {});
    void bridge.supervisor.state().then((s) => live && setAgentd({ running: s.agentd.state === 'running', pid: s.agentd.pid }), () => {});
    // A restart from this page changes the PID.
    const off = bridge.app.onRuntime((s) => setAgentd({ running: s.processes.agentd.state === 'running', pid: s.processes.agentd.pid }));
    return () => {
      live = false;
      off();
    };
  }, [bridge]);
  const running = !agentdOff && agentd?.running === true;
  const act = (name: AppActionName, row: string, done: string, unsupported: string) => () =>
    bridge.app.action(name).then(
      () => model.notify({ message: done }),
      (e) =>
        bridgeFailure(e).code === 'not_implemented'
          ? model.notify({ message: unsupported, severity: 'warning' })
          : model.notify({ message: t('about.actionFailed', { action: labelOf(row), reason: codeText(bridgeFailure(e).code) ?? t('shared.unknownReason') }), severity: 'danger', persistent: true }),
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
        </div>
      </Slab>
      <SetRow
        id="update"
        title={labelOf('update')}
        desc={t('about.update.desc')}
        control={
          <>
            {c.toggle('update')}
            <Btn size="sm" onClick={() => void bridge.app.action('check_updates').catch(() => model.notify({ message: t('about.update.unsupported'), severity: 'warning' }))}>
              {t('about.update.check')}
            </Btn>
          </>
        }
      />
      {model.value('update') === true && <SetRow id="updateChannel" title={labelOf('updateChannel')} desc={t('about.updateChannel.desc')} indent control={c.seg('updateChannel')} />}

      <RowSource of="agentd">
        <ComponentsSection c={components} />
      </RowSource>

      <SetSection title={t('about.troubleshooting')}>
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
        <SetRow
          id="fonts"
          title={labelOf('fonts')}
          desc={t('about.fonts.desc')}
          control={
            <Btn
              size="sm"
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
        <SetRow
          id="agentd"
          title={labelOf('agentd')}
          desc={i18next.t('settings:rowDesc.agentd')}
          control={
            <>
              <StatusTag state={running ? 'ok' : 'broken'} label={running ? (agentd?.pid ? t('about.agentd.runningPid', { pid: agentd.pid }) : t('common:status.running')) : t('common:status.notRunning')} />
              {running && devMode && (
                <Btn size="sm" go onClick={() => goPage({ page: 'diag' })}>
                  {t('about.agentd.goDiag')}
                </Btn>
              )}
              <Btn size="sm" loading={model.restarting} onClick={() => void model.restartBackend()}>
                {t('common:actions.restartBackgroundService')}
              </Btn>
            </>
          }
        />
        <SetRow id="devparams" title={labelOf('devparams')} desc={t('about.config.desc')} control={<Btn size="sm" go onClick={act('open_config', 'devparams', t('about.config.done'), t('about.config.unsupported'))}>{t('about.config.open')}</Btn>} />
        <ResetRow />
      </SetSection>
    </>
  );
}
