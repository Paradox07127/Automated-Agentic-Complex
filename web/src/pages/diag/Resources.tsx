import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { formatClock, fpsReadout, type RenderSample } from '../../domain';
import { useThrottled } from './useThrottled';
import type { AvatarDetails } from '../../bridge/protocol';
import { LineChart, type Pt } from '../../charts';
import { RawFold } from '../../features/trace';
import { useToast } from '../../shell/toast';
import { Btn, KV, SecHead } from '../../ui';
import { GameFrame, ReadTick } from '../../ui/game';
import { detailRaw, hasDetails, rendererName, suspendedText } from './avatarDetails';
import { why } from './useDiagActions';
import styles from './Res.module.css';

const FRAME_BUDGET_MS = 16.7;
const hms = (t: number) => formatClock(t, { seconds: true });
/** Fits two charts side by side above the host details at 600 px high. */
const CHART_H = 180;
const num1 = (v: number | null | undefined) => (v == null ? '—' : v.toFixed(1));

/** Seconds of the samples whose P95 frame time went over the 60 fps budget. */
export const overBudget = (samples: readonly RenderSample[]) => samples.filter((s) => s.p95_ms != null && s.p95_ms > FRAME_BUDGET_MS).length;

export interface ResourcesProps {
  samples: RenderSample[];
  /** Why there are no frame samples. */
  renderWhy: string;
  /** avatar.details: renderer, quality and the host's last error. */
  details: AvatarDetails | null;
  onProc: () => void;
  /** The 角色 log on 日志. */
  onLogs?: () => void;
}

/** 渲染：the frame readings large, frame rate and frame time over the last minute side by side, then the host's details. */
export function Resources({ samples, renderWhy, details, onProc, onLogs }: ResourcesProps) {
  const { t } = useTranslation(['diag', 'common']);
  const toast = useToast();
  const copyRaw = (text: string) => {
    getBridge()
      .clipboard.writeText(text)
      .then(() => toast(t('actions.copiedRaw')))
      .catch((e: unknown) => toast(t('actions.copyFailed', { why: why(e) }), { severity: 'danger' }));
  };
  // The readouts take a new sample at most once a second; the charts draw every one.
  const cur = useThrottled([...samples].reverse().find((s) => s.fps != null) ?? null);
  const over = overBudget(samples);
  const p = details?.pipeline ?? null;
  const t1 = samples.at(-1)?.at ?? 0;
  const t0 = t1 - 59_000;
  const none = samples.length === 0;
  return (
    <section className={styles.sec} aria-label={t('render.section')}>
      <SecHead
        title={t('render.title')}
        micro="FRAME 60 S"
        info={t('render.info')}
        right={
          <>
            <span>{t('render.span')}</span>
            {none && (
              <Btn size="sm" onClick={onProc}>
                {t('shared.viewProc')}
              </Btn>
            )}
          </>
        }
      />
      <div className={styles.band} data-nav-target="diag-render">
        <ReadTick size="lg" value={fpsReadout(cur?.fps)} unit="fps" label={p ? t('render.fpsTarget', { target: p.fpsTarget }) : t('host.fps')} />
        <ReadTick size="lg" value={num1(cur?.p95_ms)} unit="ms" label={t('render.p95', { count: over })} tone={over > 0 ? 'warn' : 'main'} />
        <ReadTick size="lg" value={num1(cur?.gpu_ms)} unit="ms" label="GPU" tone="ink" />
        <ReadTick size="lg" value={p ? String(Math.round(p.gpuAllocatedMB)) : '—'} unit={p ? 'MB' : undefined} label={t('host.vram')} tone="ink" />
        <span className={styles.opt}>
          <ReadTick
            size="lg"
            value={p ? String(p.fpsRequested) : '—'}
            unit={p ? 'fps' : undefined}
            label={p ? (p.suspended != null || p.fpsRequested === 0 ? t('render.requestedPaused') : t('render.requestedRunning')) : t('render.requested')}
            tone="ink"
          />
        </span>
      </div>
      <div className={styles.charts}>
        <GameFrame variant="chart" compact title={t('host.fps')} micro="FRAME RATE 60 S" label={t('host.fps')}>
          <div className={styles.plot}>
            <LineChart
              label={t('render.fpsChart')}
              series={[{ id: 'fps', label: t('host.fps'), pts: samples.map((s) => [s.at, s.fps] as Pt) }]}
              t0={t0}
              t1={t1}
              yMin={20}
              yMax={66}
              h={CHART_H}
              area
              limit={[
                { v: 60, label: t('render.targetAt', { value: 60 }), name: t('render.targetLine') },
                { v: 30, label: t('render.lowAt', { value: 30 }), tone: 'danger', name: t('render.lowLine') },
              ]}
              fmtY={(v) => (v == null ? '—' : `${Math.round(v)} fps`)}
              fmtT={hms}
              st={none ? 'empty' : 'ok'}
              empty={renderWhy}
            />
          </div>
        </GameFrame>
        <GameFrame variant="chart" compact title={t('render.frameTime')} micro="FRAME TIME MS" label={t('render.frameTime')}>
          <div className={styles.plot}>
            <LineChart
              label={t('render.frameTimeChart')}
              series={[
                { id: 'p95', label: 'P95', pts: samples.map((s) => [s.at, s.p95_ms] as Pt) },
                { id: 'gpu', label: 'GPU', pts: samples.map((s) => [s.at, s.gpu_ms] as Pt) },
              ]}
              t0={t0}
              t1={t1}
              yMin={0}
              yMax={30}
              h={CHART_H}
              limit={{ v: FRAME_BUDGET_MS, label: t('render.budgetAt', { value: FRAME_BUDGET_MS }), tone: 'warning', name: t('render.budgetLine') }}
              fmtY={(v) => (v == null ? '—' : `${v.toFixed(1)} ms`)}
              fmtT={hms}
              st={none ? 'empty' : 'ok'}
              empty={renderWhy}
            />
          </div>
        </GameFrame>
      </div>
      {hasDetails(details) && (
        <GameFrame title={t('host.title')} micro="AVATAR DETAILS" label={t('host.title')}>
          <div className={styles.host}>
            <div className={styles.kv}>
              <KV
                items={[
                  { key: t('host.renderer'), value: rendererName(details.renderer) },
                  { key: t('host.build'), value: details.build ? details.build.slice(0, 8) : null, mono: true },
                  { key: t('host.character'), value: p?.character ?? null },
                ]}
              />
              <KV
                items={[
                  { key: t('host.appearance'), value: p?.appearance ?? null },
                  { key: t('host.ssaa'), value: p ? `${p.ssaa}×` : null },
                  { key: t('host.shadow'), value: p ? String(p.shadowResolution) : null },
                ]}
              />
              <KV
                items={[
                  { key: t('host.outline'), value: p?.outline ?? null },
                  { key: t('host.pause'), value: p ? (p.suspended != null ? suspendedText(p.suspended) : t('shared.none')) : null },
                  {
                    key: t('host.lastIssue'),
                    value: p?.error && onLogs ? (
                      <>
                        {p.error}{' '}
                        <Btn size="sm" variant="text" go onClick={onLogs}>
                          {t('common:nav.logs')}
                        </Btn>
                      </>
                    ) : (p?.error ?? (p ? t('shared.none') : null)),
                  },
                ]}
              />
            </div>
            <RawFold raw={detailRaw(details)} rawLabel={t('host.raw')} onCopy={copyRaw} />
          </div>
        </GameFrame>
      )}
    </section>
  );
}
