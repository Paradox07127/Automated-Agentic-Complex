import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { dayKey, secToMs } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { useDemo } from '../../shell/demo';
import { useGo } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { ErrBar, Region, Sheet } from '../../ui';
import { memoriesOf, pageNow, parseEp } from '../observe/data';
import { EpisodeDetail } from '../observe/EpisodeDetail';
import { EpisodeEvidence } from '../observe/EpisodeEvidence';
import { episodeApps, rankFromSummary } from '../observe/model';
import { useActions } from '../observe/useActions';
import type { WireSessionSummary } from './today';
import { useEpisodeSheet } from './useEpisodeSheet';
import s from './DayTimeline.module.css';

export function SummarySheet({ row, error, onRetry, onClose }: { row: WireSessionSummary | null; error?: string | null; onRetry?: () => void; onClose: () => void }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  return (
    <Sheet open title={row?.title ?? t('timeline.origin.l1')} width={480} onClose={onClose}>
      {error ? (
        <ErrBar message={error} onRetry={onRetry} />
      ) : !row ? (
        <p className={s.cap}>{t('timeline.summaryGone')}</p>
      ) : (
        <div className={s.sheet}>
          <p className={`${s.cap} num`}>
            {formatClock(secToMs(row.start))}–{formatClock(secToMs(row.end))}
            {row.project ? ` │ ${row.project}` : ''}
          </p>
          {row.goal && (
            <div>
              <div className={s.eb}>{t('timeline.goal')}</div>
              <p data-selectable="">{row.goal}</p>
            </div>
          )}
          <div>
            <div className={s.eb}>{t('timeline.did')}</div>
            {row.did.length ? (
              <ul className={s.items}>
                {row.did.map((d, i) => (
                  <li key={i} data-selectable="">
                    {d.text}
                  </li>
                ))}
              </ul>
            ) : (
              <p className={s.cap}>{t('timeline.noRecord')}</p>
            )}
          </div>
          <div>
            <div className={s.eb}>{t('timeline.outcome')}</div>
            <p data-selectable="">{row.outcome || t('timeline.noOutcome')}</p>
          </div>
          {row.next_steps.length > 0 && (
            <div>
              <div className={s.eb}>{t('timeline.nextSteps')}</div>
              <ul className={s.items}>
                {row.next_steps.map((x, i) => (
                  <li key={i} data-selectable="">
                    {x}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}

/** One episode's detail in a sheet; `ep` is the `ep` URL value (`{id}` or `{id}@{date}`). Mounts its reads only while open. */
export function EpisodeSheet({ ep, onClose }: { ep: string; onClose: () => void }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const flags = useDemo();
  const go = useGo();
  const ref = parseEp(ep);
  const d = useEpisodeSheet(flags, ref?.date ?? dayKey(pageNow()));
  // The blacklist is 屏幕感知's: agentd refuses it while that is off.
  const excludeOff = usePlugins().screen_awareness ? null : offReason('screen_awareness');
  const act = useActions();
  const [evidence, setEvidence] = useState<string | null>(null);
  const rank = useMemo(() => rankFromSummary(d.apps), [d.apps]);
  const e = d.episodes.find((x) => x.id === ref?.id) ?? null;
  const mems = e ? memoriesOf(d.facts, e.id) : [];
  return (
    <>
      <Sheet open title={t('timeline.episode')} width={480} onClose={onClose}>
        <Region q={d.src} what={t('timeline.episode')} reserve={{ height: 160 }} isEmpty={() => !e} empty={{ text: t('timeline.episodeGone') }}>
          {() => (
            <EpisodeDetail
              episode={e}
              apps={e ? episodeApps(e, d.spans?.segs ?? null, d.now) : []}
              memories={mems}
              rank={rank}
              now={d.now}
              onMemory={(id) => go({ page: 'memory', sel: id })}
              onExclude={act.exclude}
              excludeOff={excludeOff}
              onDelete={() => e && act.deleteEpisode(e, mems.length, onClose)}
              onEvidence={() => e && setEvidence(e.id)}
            />
          )}
        </Region>
      </Sheet>
      <EpisodeEvidence id={evidence} onClose={() => setEvidence(null)} />
      {act.confirmNode}
    </>
  );
}
