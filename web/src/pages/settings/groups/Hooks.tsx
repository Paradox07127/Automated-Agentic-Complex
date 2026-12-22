import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { getBridge, type AppInfo } from '../../../bridge';
import { DIAG_STATE_KEY, readDiagState } from '../../../data/diag';
import { bridgeFailure } from '../../../domain/errorText';
import { disconnectHooks, failure } from '../api';
import { useSettings } from '../ctx';
import { diagView, unreadText, type Hook } from '../diag';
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

const stateText = (h: Hook) => i18next.t(h.installed == null ? 'settingsGroups:hooks.cantCheck' : h.installed ? 'settingsGroups:hooks.installed' : 'settingsGroups:hooks.notInstalled');

function tag(h: Hook) {
  return <StatusTag state={h.installed ? 'ok' : 'idle'} label={stateText(h)} />;
}

/** Claude Code's approval hook under 智能体会话: installed or not from `/diag/state`, the install steps while it is not, removal through agentd. */
export function HookRows() {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, agentdOff, diag, reload } = useSettings();
  const bridge = getBridge();
  const qc = useQueryClient();
  const [checking, setChecking] = useState(false);
  // Reads /diag/state anew and says what it found, as an unchanged state shows nothing new on the row.
  const recheck = async () => {
    setChecking(true);
    try {
      const fresh = diagView(await qc.fetchQuery({ queryKey: DIAG_STATE_KEY, queryFn: readDiagState, staleTime: 0 })).hooks?.claude;
      model.notify({ message: t('hooks.rechecked', { state: fresh ? stateText(fresh) : t('hooks.cantCheck') }) });
    } catch (e) {
      model.notify({ message: t('hooks.recheckFailed', { error: failure(e).text }), severity: 'warning' });
    } finally {
      setChecking(false);
    }
  };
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
      // `declined`: the user cancelled the shell's confirm, which needs no word.
      (e: unknown) => bridgeFailure(e).code !== 'declined' && model.notify({ message: t('hooks.cantRun'), severity: 'warning' }),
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
      desc={h == null ? (unreadText(diag, 'hooks') ?? '—') : t('hooks.desc')}      indent
      control={
        <>
          {h && tag(h)}
          {h?.installed && (
            <Btn disabled={ro || agentdOff} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={uninstall}>
              {t('hooks.uninstall')}
            </Btn>
          )}
          <Btn loading={checking} disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={() => void recheck()}>
            {t('shared.recheck')}
          </Btn>
        </>
      }
    >
      {h && h.installed !== true && (
        <ol className={styles.files} aria-label={t('hooks.stepsLabel')}>
          {(installer?.length ? installer : noInstaller()).map((s, i) => (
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
