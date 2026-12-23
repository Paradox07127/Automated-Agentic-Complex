import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AppInfo } from '../../../bridge';
import { useBackendRecovering, useRuntimeSnapshot } from '../../../data/runtimeSnapshot';
import i18next from '../../../i18n';
import { setDevMode, useDevMode } from '../../../shell/devMode';
import { appAction } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { Btn, StatusTag, Switch } from '../../../ui';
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
  const devMode = useDevMode();
  const bridge = getBridge();
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [runtime] = useRuntimeSnapshot();
  const agentd = runtime?.processes.agentd, update = runtime?.update;
  const recovering = useBackendRecovering(agentdOff);
  useEffect(() => {
    // A failed read leaves the plate at「—」.
    void bridge.app.info().then(setInfo, () => {});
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
            {update?.state === 'downloading' && <Progress pct={Math.round(update.fraction * 100)} label={t('about.update.downloading', { version: update.version })} />}
            {update?.state === 'ready' && (
              <>
                <StatusTag state="waiting" label={t('about.update.nextLaunch', { version: update.version })} />
                <Btn size="sm" onClick={act('install_update', 'update', null, t('about.update.unsupported'))}>
                  {t('about.update.restartNow')}
                </Btn>
              </>
            )}
            {!update && <Btn size="sm" onClick={() => void bridge.app.action('check_updates').catch(() => model.notify({ message: t('about.update.unsupported'), severity: 'warning' }))}>
              {t('about.update.check')}
            </Btn>}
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
              <StatusTag state={running ? 'ok' : recovering ? 'waiting' : 'broken'} label={running ? (agentd?.pid ? t('about.agentd.runningPid', { pid: agentd.pid }) : t('common:status.running')) : t(recovering ? 'common:status.backendRecovering' : 'common:status.backendDown')} />
              {(running ? devMode : !recovering) && (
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
    </>
  );
}
