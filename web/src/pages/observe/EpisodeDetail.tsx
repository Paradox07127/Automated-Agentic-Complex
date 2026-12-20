import { useTranslation } from 'react-i18next';
import { formatDuration, unhidden, type Episode, type Fact } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { unmasked } from '../../i18n/unmask';
import { Btn, Plate, Row } from '../../ui';
import { catOf, colorOf, type AppRank } from './model';
import s from './Timeline.module.css';

interface EpisodeDetailProps {
  episode: Episode | null;
  /** Apps used inside the episode; minutes only with the observation events. */
  apps: Array<{ app: string; minutes: number | null }>;
  memories: Fact[];
  rank: AppRank;
  now: number;
  onMemory: (factId: string) => void;
  onExclude: (app: string) => void;
  /** Why 排除 is off, else null. */
  excludeOff?: string | null;
  onDelete: () => void;
  onEvidence: () => void;
}

/** 02 选中片段（板）：时间段与时长、标题和摘要、使用的应用、生成的记忆（→ 记忆页）、[排除 应用] [删除片段]。 */
export function EpisodeDetail({ episode: e, apps, memories, rank, now, onMemory, onExclude, excludeOff, onDelete, onEvidence }: EpisodeDetailProps) {
  const { t } = useTranslation('observe');
  if (!e) {
    return (
      <div className={s.detNone}>
        <span className={s.cap}>{t('episode.none')}</span>
      </div>
    );
  }
  const main = apps[0]?.app;
  return (
    <div className={s.detWrap}>
      <Plate no="02" label={t('episode.plate')}>
        <div className={s.det}>
          <div className={s.detTime}>
            <span className="num">
              {formatClock(e.start)}–{e.end ? formatClock(e.end) : t('episode.ongoing')}
            </span>
            <span className={`${s.cap} num`}>{formatDuration((e.end ?? now) - e.start)}</span>
          </div>
          <div className={s.detMain}>
            <div className={s.detT} data-selectable="">
              {unmasked(unhidden(e.title))}
            </div>
            {e.description && (
              <div className={s.detS} data-selectable="">
                {unmasked(unhidden(e.description))}
              </div>
            )}
            <div className={s.detApps}>
              {apps.map((a) => (
                <span key={a.app} className={s.app}>
                  <i style={{ background: colorOf(catOf(rank, a.app)) }} aria-hidden="true" />
                  {unhidden(a.app)}
                  {a.minutes != null && <span className="num">{t('episode.minutes', { count: a.minutes })}</span>}
                </span>
              ))}
            </div>
          </div>
          <div className={s.detMem}>
            <div className={s.eb}>
              {t('episode.memories')}<span className="num">{memories.length}</span>
            </div>
            {memories.length ? (
              memories.map((m) => (
                <Row key={m.id} height="compact" title={unmasked(m.text)} tip={t('episode.viewMemory')} onClick={() => onMemory(m.id)} />
              ))
            ) : (
              <span className={s.cap}>{t('episode.noMemories')}</span>
            )}
          </div>
          <div className={s.detAct}>
            {main && main !== '<hidden>' && (
              <Btn size="sm" variant="secondary" disabled={excludeOff != null} disabledReason={excludeOff ?? undefined} onClick={() => onExclude(main)}>
                {t('episode.exclude', { app: main })}
              </Btn>
            )}
            <Btn size="sm" variant="danger" onClick={onDelete}>
              {t('episode.delete')}
            </Btn>
            <Btn size="sm" variant="text" onClick={onEvidence}>
              {t('episode.viewSource')}
            </Btn>
          </div>
        </div>
      </Plate>
    </div>
  );
}
