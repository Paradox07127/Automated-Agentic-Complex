import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { getBridge, type AppInfo } from '../../../bridge';
import { disconnectHooks, failure } from '../api';
import { useSettings } from '../ctx';
import type { Hook } from '../diag';
import { Btn, StatusTag } from '../../../ui';
import { SetRow } from '../SetRow';
import { runInTerminal } from '../terminal';
import styles from '../groups.module.css';

type Step = AppInfo['hookInstallSteps'][number];

/** Stand-ins for the dry run and install when the app gives no installer; their buttons stay disabled. */
const noInstaller = (): Step[] => [
  { label: i18next.t('settingsGroups:hooks.steps.preview'), command: '', terminal: true },
  { label: i18next.t('settingsGroups:hooks.steps.install'), command: '', terminal: true },
];

/** The app's installer steps, or the disabled stand-ins. */
function installSteps(installer: Step[]): Step[] {
  return installer.length ? installer : noInstaller();
}

function tag(h: Hook) {
  if (h.installed == null) return <StatusTag state="idle" label={i18next.t('settingsGroups:hooks.cantCheck')} />;
  return h.installed ? <StatusTag state="ok" label={i18next.t('settingsGroups:hooks.installed')} /> : <StatusTag state="idle" label={i18next.t('settingsGroups:hooks.notInstalled')} />;
}

/** Claude Code's approval hook under 智能体会话: installed or not from `/diag/state`, the install steps while it is not, removal through agentd. */
export function HookRows() {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, agentdOff, diag, reload } = useSettings();
  const bridge = getBridge();
  const [installer, setInstaller] = useState<Step[] | null>(null);
  useEffect(() => {
    let live = true;
    void bridge.app.info().then(
      (i) => live && setInstaller(i.hookInstallSteps),
      () => live && setInstaller([]),
    );
    return () => {
      live = false;
    };
  }, [bridge]);
  const missing = installer?.length === 0;
  const run = (s: Step) =>
    void runInTerminal(bridge, s.command).then(
      (how) => model.notify({ message: how === 'ran' ? t('hooks.ranInTerminal', { step: s.label }) : t('hooks.copied') }),
      () => model.notify({ message: t('hooks.cantRun'), severity: 'warning' }),
    );
  const uninstall = () =>
    model.ask({
      title: t('hooks.uninstallTitle'),
      note: t('hooks.uninstallNote'),
      confirmLabel: t('hooks.uninstall'),
      onConfirm: () =>
        disconnectHooks('claude').then(
          () => {
            reload('diag');
            model.notify({ message: t('hooks.uninstalled') });
          },
          (e) => model.notify({ message: t('hooks.uninstallFailed', { error: failure(e).text }), severity: 'danger', persistent: true }),
        ),
    });

  const h = diag.hooks?.claude ?? null;
  return (
    <SetRow
      id="hooks"
      title={t('hooks.title')}
      desc={h == null ? '—' : t('hooks.desc')}
      indent
      control={
        <>
          {h && tag(h)}
          {h?.installed && (
            <Btn disabled={ro || agentdOff} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={uninstall}>
              {t('hooks.uninstall')}
            </Btn>
          )}
          <Btn disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={() => reload('diag')}>
            {t('shared.recheck')}
          </Btn>
        </>
      }
    >
      {h && h.installed !== true && (
        <ol className={styles.files} aria-label={t('hooks.stepsLabel')}>
          {installSteps(installer ?? []).map((s, i) => (
            <li key={s.label}>
              <span className={styles.t2} title={s.command || undefined}>
                {i + 1}. {s.label}
              </span>
              <Btn go disabled={ro || !s.command} onClick={() => run(s)}>
                {t('hooks.runInTerminal')}
              </Btn>
            </li>
          ))}
          {missing && <li className={styles.t2}>{t('hooks.noInstaller')}</li>}
        </ol>
      )}
    </SetRow>
  );
}
