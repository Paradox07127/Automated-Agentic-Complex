import { useTranslation } from 'react-i18next';
import { formatDuration, unhidden, type Episode, type Fact } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { unmasked } from '../../i18n/unmask';
import { Btn, Plate, Row } from '../../ui';
import s from './Timeline.module.css';

interface EpisodeDetailProps {
  episode: Episode;
  memories: Fact[];
  /** The apps with a category colour, in order. */
  rank: string[];
  now: number;
  onMemory: (factId: string) => void;
  onExclude: (app: string) => void;
  /** Why 排除 is off, else null. */
  excludeOff: string | null;
  onDelete: () => void;
  onEvidence: () => void;
}

export function EpisodeDetail({ episode: e, memories, rank, now, onMemory, onExclude, excludeOff, onDelete, onEvidence }: EpisodeDetailProps) {
  const { t } = useTranslation('observe');
  const main = e.apps[0];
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
              {e.apps.map((app) => (
                <span key={app} className={s.app}>
                  <i style={{ background: `var(--ef-cat-${rank.indexOf(app) + 1 || 'other'})` }} aria-hidden="true" />
                  {unhidden(app)}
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
