import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get } from '../../bridge/agentd';
import type { MemorySessionsResponse } from '../../bridge/agentd-routes.generated';
import { appNow } from '../../bridge/clock';
import { useEpisodes } from '../../data/episodes';
import { useMemory } from '../../data/memory';
import { dayKey, fromAttention, fromEpisode, secToMs, type AppTime, type WireAttention } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { navigate as go } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { Region, Sheet, type RegionSource } from '../../ui';
import { errorText } from '../../features/observe/data';
import { EpisodeDetail } from './EpisodeDetail';
import { EpisodeEvidence } from './EpisodeEvidence';
import { useActions } from '../../features/observe/useActions';
import s from './DayTimeline.module.css';

/** The three apps used longest today, which get category colours 1–3; 其他 is agentd's own rest bucket. */
const topApps = (apps: AppTime[]) => apps.filter((a) => a.app !== '其他').sort((a, b) => b.seconds - a.seconds).slice(0, 3).map((a) => a.app);

export function SummarySheet({ row, q, onClose }: { row: MemorySessionsResponse['sessions'][number] | null; q: RegionSource<unknown>; onClose: () => void }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  return (
    <Sheet open title={row?.title ?? t('timeline.origin.l1')} width={480} onClose={onClose}>
      <Region q={q} what={t('timeline.origin.l1')} reserve={{ height: 160 }} reasonText={errorText} isEmpty={() => !row} empty={{ text: t('timeline.summaryGone') }}>
        {() => row && (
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
      </Region>
    </Sheet>
  );
}

/** One episode's detail in a sheet; `ep` is the `ep` URL value: `{id}`, or `{id}@{YYYY-MM-DD}` when it came from a fact's evidence.
 *  With 每日简报 off agentd refuses the episodes and the sheet says so; the memories follow 轻量 AI, the app colours 屏幕感知. */
export function EpisodeSheet({ ep, onClose }: { ep: string; onClose: () => void }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const plugins = usePlugins();
  const now = appNow();
  const [id, date = dayKey(now)] = ep.split('@');
  const eps = useEpisodes(date, { select: (r) => r.episodes.map(fromEpisode) });
  const rank = useQuery({
    queryKey: ['observe', 'attention', 'app'],
    queryFn: async () => fromAttention(await get<WireAttention>('/attention/summary?by=app')),
    enabled: plugins.screen_awareness,
    select: topApps,
  });
  // A disabled read still returns what it cached while its plug-in was on.
  const facts = useMemory({ enabled: plugins.light_ai }).data?.facts;
  const act = useActions();
  const [evidence, setEvidence] = useState<string | null>(null);
  const e = eps.data?.find((x) => x.id === id);
  const mems = plugins.light_ai && facts ? facts.filter((f) => f.evidence.some((r) => r.startsWith(`episode:${id}@`))) : [];
  return (
    <>
      <Sheet open title={t('timeline.episode')} width={480} onClose={onClose}>
        <Region q={eps} reasonText={errorText} what={t('timeline.episode')} reserve={{ height: 160 }} isEmpty={() => !e} empty={{ text: t('timeline.episodeGone') }}>
          {() =>
            e && (
              <EpisodeDetail
                episode={e}
                memories={mems}
                rank={plugins.screen_awareness ? (rank.data ?? []) : []}
                now={now}
                onMemory={(sel) => go({ page: 'memory', sel })}
                onExclude={act.exclude}
                excludeOff={plugins.screen_awareness ? null : offReason('screen_awareness')}
                onDelete={() => act.deleteEpisode(e, mems.length, onClose)}
                onEvidence={() => setEvidence(e.id)}
              />
            )
          }
        </Region>
      </Sheet>
      <EpisodeEvidence id={evidence} onClose={() => setEvidence(null)} />
      {act.confirmNode}
    </>
  );
}
