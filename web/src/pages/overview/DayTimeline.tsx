import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { dayKey, formatClock, secToMs } from '../../domain';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { useGo } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { Btn, Fold, Icon, Region, Row, Sheet, type IconName, type RegionSource, type RowProps } from '../../ui';
import { memoriesOf, pageNow, parseEp } from '../observe/data';
import { EpisodeDetail } from '../observe/EpisodeDetail';
import { EpisodeEvidence } from '../observe/EpisodeEvidence';
import { episodeApps, rankFromSummary } from '../observe/model';
import { useActions } from '../observe/useActions';
import { TIMELINE_CAP, type TimelineEntry, type TodaySource, type WireSessionSummary } from './today';
import { useEpisodeSheet } from './useEpisodeSheet';
import s from './DayTimeline.module.css';

const ICON: Record<TodaySource, IconName> = { claude: 'tool', codex: 'tool', role: 'user', own: 'bolt', app: 'grid', web: 'hub', chat: 'send' };

/** The row's category bar: role work as a mission, a coding session as one, the rest without. */
const CATEGORY: Record<TodaySource, RowProps['category']> = { claude: 'neutral', codex: 'neutral', role: 'mission', own: 'mission', app: 'none', web: 'none', chat: 'none' };

export const SOURCE: Record<TodaySource, { icon: IconName; label: string }> = labelTable(['claude', 'codex', 'role', 'own', 'app', 'web', 'chat'] as const, (id) => ({
  icon: ICON[id],
  label: id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : id === 'chat' ? i18next.t('common:nav.chat') : i18next.t(`overview:timeline.source.${id}`),
}));

export interface DayTimelineProps {
  q: RegionSource<TimelineEntry[]>;
  /** The L1 rows behind `open.summary` entries. */
  summaries: readonly WireSessionSummary[];
  now: number;
  /** Section title; defaults to 今日时间线. */
  title?: string;
  /** Entries other than a session summary, which opens here. */
  onOpen: (e: TimelineEntry) => void;
  /** The summary open on arrival (the URL's `sum`); null for none. */
  sum?: string | null;
}

function Entry({ e, now, onOpen }: { e: TimelineEntry; now: number; onOpen: () => void }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const devMode = useDevMode();
  const src = SOURCE[e.source];
  const span = `${formatClock(e.t0)}–${e.t1 >= now ? t('timeline.now') : formatClock(e.t1)}`;
  return (
    <li>
      <Row
        height="compact"
        category={CATEGORY[e.source]}
        title={
          <span className={s.line}>
            <span className={s.time}>{span}</span>
            <span className={s.src}>
              <Icon name={src.icon} size={14} />
              {src.label}
            </span>
            <span className={s.title}>{e.title}</span>
          </span>
        }
        right={devMode && <span className={s.tag}>{t(`timeline.origin.${e.origin}`)}</span>}
        tip={e.title}
        disabled={Object.keys(e.open).length === 0}
        disabledReason={t('timeline.unlisted')}
        data-entry={e.id}
        data-source={e.source}
        onClick={onOpen}
      />
    </li>
  );
}

export function SummarySheet({ row, onClose }: { row: WireSessionSummary; onClose: () => void }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  return (
    <Sheet open title={row.title} width={480} onClose={onClose}>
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
    </Sheet>
  );
}

/** 今日时间线: short rows (time, source icon, title), newest first, the first 30 until 展开全部; a row opens its detail. */
export function DayTimeline({ q, summaries, now, title, onOpen, sum: asked = null }: DayTimelineProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const [all, setAll] = useState(false);
  const [sum, setSum] = useState<string | null>(asked);
  useEffect(() => setSum(asked), [asked]);
  const open = summaries.find((r) => r.id === sum) ?? null;
  return (
    <div data-nav-target="timeline" data-g="rewards">
      <Fold id="timeline" variant="head" label={title ?? t('timeline.today')} count={q.data?.length} defaultOpen autoOpen={q.status === 'error'}>
        <Region q={q} what={t('timeline.what')} reserve={{ rows: 6 }} empty={{ text: t('timeline.empty') }}>
          {(entries) => (
            <>
              <ul className={s.list}>
                {(all ? entries : entries.slice(0, TIMELINE_CAP)).map((e) => (
                  <Entry key={e.id} e={e} now={now} onOpen={() => (e.open.summary ? setSum(e.open.summary) : onOpen(e))} />
                ))}
              </ul>
              {!all && entries.length > TIMELINE_CAP && (
                <div className={s.more}>
                  <Btn size="sm" variant="text" onClick={() => setAll(true)}>
                    {t('timeline.showAll', { count: entries.length })}
                  </Btn>
                </div>
              )}
            </>
          )}
        </Region>
      </Fold>
      {open && <SummarySheet row={open} onClose={() => setSum(null)} />}
    </div>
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
  const act = useActions(() => {});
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
