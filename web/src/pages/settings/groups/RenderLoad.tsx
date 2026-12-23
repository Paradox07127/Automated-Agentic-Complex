import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import type { AvatarStats } from '../../../bridge/avatar';
import { useRuntimeSnapshot } from '../../../data/runtimeSnapshot';
import { RUNTIME_DOWN } from '../../../features/character/useHostCharacter';
import { SRow } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import styles from './Character.module.css';

const ms = (v: number) => (Math.round(v * 10) / 10).toString();

const alike = (a: AvatarStats, b: AvatarStats) =>
  a.gpuLoad === b.gpuLoad && Math.round(a.fps) === Math.round(b.fps) && (a.gpuMs == null || b.gpuMs == null ? (a.gpuMs == null) === (b.gpuMs == null) : ms(a.gpuMs) === ms(b.gpuMs));

/** 实时负载: frame rate against `cap` and GPU time against the frame budget; `reloading`: a saved row waits for her restart. */
export function RenderLoad({ cap, reloading }: { cap: number; reloading: boolean }) {
  const { t } = useTranslation(['character', 'surfaces']);
  const rt = useRuntimeSnapshot();
  const [stats, setStats] = useState<AvatarStats | null>(null);
  useEffect(() => getBridge().avatar.onStats((s) => setStats((was) => (was && alike(was, s) ? was : s))), []);

  const state = rt?.processes.avatar.state;
  const why = reloading || state === 'starting' ? 'reloading' : state && RUNTIME_DOWN.has(state) ? 'down' : rt?.visibility.hidden ? 'hidden' : null;
  // A reading from before she went away is not hers now.
  if (why && stats) setStats(null);

  const budget = 1000 / cap;
  // The state is toned so that it stays in a narrow window, where a plain description is hidden.
  const desc = !stats
    ? undefined
    : stats.gpuLoad === 'background'
      ? t('surfaces:chip.loadBackground')
      : stats.gpuLoad === 'settings'
        ? t('surfaces:chip.loadSettings')
        : t('renderLoad.ok');
  return (
    <SRow
      id="render-load"
      title={t('renderLoad.title')}
      desc={desc}
      descTone={stats ? (stats.gpuLoad ? 'attention' : 'ok') : undefined}
      control={
        !stats ? (
          <span className={styles.loadNone}>{t(`renderLoad.${why ?? 'waiting'}`)}</span>
        ) : (
          <div className={styles.load}>
            <span className={styles.loadKey}>{t('renderLoad.fps')}</span>
            <span className={styles.loadValue}>{t('renderLoad.fpsValue', { fps: Math.round(stats.fps), cap })}</span>
            <span className={styles.loadKey}>{t('renderLoad.gpu')}</span>
            {stats.gpuMs != null ? (
              <>
                <LoadBar variant="port" label={t('renderLoad.gpuMeter')} fraction={stats.gpuMs / budget} />
                <span className={styles.loadValue}>{t('renderLoad.gpuValue', { ms: ms(stats.gpuMs), budget: ms(budget) })}</span>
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
