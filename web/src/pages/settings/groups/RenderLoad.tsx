import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import type { AvatarStats } from '../../../bridge/avatar';
import type { RuntimeSnapshot } from '../../../bridge/runtimeSnapshot';
import { RUNTIME_DOWN } from '../../../features/character/useHostCharacter';
import { SRow } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import styles from './Character.module.css';

const ms = (v: number) => (Math.round(v * 10) / 10).toString();

/** 画面's 实时负载 under 画质总档: her frame rate against `cap`, the GPU's time per frame against the frame budget, and whether the GPU is
 *  overloaded, from avatar.onStats; while she is hidden, down or `reloading` (a saved row waits for her restart), why there is no reading. */
export function RenderLoad({ cap, reloading }: { cap: number; reloading: boolean }) {
  const { t } = useTranslation(['character', 'surfaces']);
  const [rt, setRt] = useState<RuntimeSnapshot | null>(null);
  const [stats, setStats] = useState<AvatarStats | null>(null);
  useEffect(() => {
    let live = true;
    let pushed = false;
    getBridge()
      .app.runtime()
      .then((s) => live && !pushed && setRt(s), (e) => console.error('reading runtime failed', e));
    const off = getBridge().app.onRuntime((s) => {
      pushed = true;
      setRt(s);
    });
    return () => {
      live = false;
      off();
    };
  }, []);
  useEffect(() => getBridge().avatar.onStats(setStats), []);

  const state = rt?.processes.avatar.state;
  const why = reloading || state === 'starting' ? 'reloading' : state && RUNTIME_DOWN.has(state) ? 'down' : rt?.visibility.hidden ? 'hidden' : null;
  // A reading from before she went away is not hers now.
  useEffect(() => {
    if (why) setStats(null);
  }, [why]);

  const budget = 1000 / cap;
  const shown = why ? null : stats;
  // The state is toned so that it stays in a narrow window, where a plain description is hidden.
  const desc = !shown
    ? undefined
    : shown.gpuLoad === 'background'
      ? t('surfaces:chip.loadBackground')
      : shown.gpuLoad === 'settings'
        ? t('surfaces:chip.loadSettings')
        : t('renderLoad.ok');
  return (
    <SRow
      id="render-load"
      title={t('renderLoad.title')}
      desc={desc}
      descTone={shown ? (shown.gpuLoad ? 'attention' : 'ok') : undefined}
      control={
        !shown ? (
          <span className={styles.loadNone}>{t(`renderLoad.${why ?? 'waiting'}`)}</span>
        ) : (
          <div className={styles.load}>
            <span className={styles.loadKey}>{t('renderLoad.fps')}</span>
            <span className={styles.loadValue}>{t('renderLoad.fpsValue', { fps: Math.round(shown.fps), cap })}</span>
            <span className={styles.loadKey}>{t('renderLoad.gpu')}</span>
            {shown.gpuMs != null ? (
              <>
                <LoadBar variant="port" label={t('renderLoad.gpuMeter')} fraction={shown.gpuMs / budget} />
                <span className={styles.loadValue}>{t('renderLoad.gpuValue', { ms: ms(shown.gpuMs), budget: ms(budget) })}</span>
              </>
            ) : (
              <span className={styles.loadNone}>{t('renderLoad.gpuNone')}</span>
            )}
          </div>
        )
      }
    />
  );
}
