import { useTranslation } from 'react-i18next';
import { activityLabel, CORRECTABLE_ACTIVITIES, formatMs } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { Btn, Menu, Pill } from '../../ui';
import { DarkRow, GameTable, StatusLamp, type GameTableRow } from '../../ui/game';
import type { NowData, TaskGuess } from '../observe/data';
import type { InterpRun } from './data';
import { None, Panel, Reads } from './Detail';
import { runError, runLamp, runState } from './labels';
import { median } from './model';
import styles from './Views.module.css';

/** Codes a correction may pick, with their names. */
const choices = () => CORRECTABLE_ACTIVITIES.map((k) => [k, activityLabel(k)] as const);

export interface NowActs {
  onCorrect: (code: string | null, label: string) => void;
  onReject: (g: TaskGuess) => void;
  onClear: (types: string[]) => void;
}

/** 她现在的理解：焦点、推断 [更正]、任务 [否认]、本轮上下文 [清除]；唯一能当场纠正推断的地方。 */
function Now({ now, guess, taskUnread, onCorrect, onReject, onClear }: { now: NowData | null; guess: TaskGuess | null; taskUnread: boolean } & NowActs) {
  const { t } = useTranslation(['pipeline', 'common']);
  const act = now?.activity;
  const clearable = now?.items.filter((i) => i.clearable) ?? [];
  const key = (k: string) => <span className={styles.key}>{k}</span>;
  return (
    <div className={styles.now}>
      <DarkRow
        lead={key(t('interp.now.focus'))}
        title={
          now?.focus ? (
            <>
              <span className={styles.vh}>{t('interp.now.focusLead')}</span>
              {now.focus.app}
              {now.focus.dwellS != null && <small className={`${styles.dim} num`}>{t('interp.now.minutes', { count: Math.round(now.focus.dwellS / 60) })}</small>}
            </>
          ) : (
            <span className={styles.dim}>{t('interp.now.noFocus')}</span>
          )
        }
      />
      <DarkRow
        lead={key(t('interp.now.guess'))}
        title={
          act ? (
            <>
              <span className={styles.vh}>{t('interp.now.guessLead')}</span>
              {act.label}
              {act.corrected && (
                <span className={styles.pillAt}>
                  <Pill>{t('interp.now.corrected')}</Pill>
                </span>
              )}
            </>
          ) : (
            <span className={styles.dim}>{t('interp.now.unsure')}</span>
          )
        }
        end={
          act && (
            <Menu
              label={t('interp.now.correct')}
              align="right"
              items={[
                { kind: 'head', label: t('interp.now.correctHead') },
                ...choices().filter(([k]) => k !== act.code).map(([k, label]) => ({ kind: 'item' as const, label, onSelect: () => onCorrect(k, label) })),
                ...(act.corrected ? [{ kind: 'sep' as const }, { kind: 'item' as const, label: t('interp.now.undoCorrect'), onSelect: () => onCorrect(null, '') }] : []),
              ]}
            />
          )
        }
      />
      <DarkRow
        lead={key(t('interp.now.task'))}
        title={
          guess ? (
            <>
              <span className={styles.vh}>{t('interp.now.taskLead')}</span>
              {guess.task}
              {guess.expiresAt != null && <small className={`${styles.dim} num`}>{t('interp.now.until', { time: formatClock(guess.expiresAt) })}</small>}
            </>
          ) : (
            <span className={styles.dim}>{taskUnread ? t('interp.now.taskUnread') : t('interp.now.noTask')}</span>
          )
        }
        end={
          guess && (
            <Btn size="sm" icon="close" onClick={() => onReject(guess)}>
              {t('interp.now.deny')}
            </Btn>
          )
        }
      />
      <DarkRow
        lead={key(t('interp.now.ctx'))}
        title={
          now && now.items.length > 0 ? (
            <span className={styles.chips}>
              <span className={styles.vh}>{t('interp.now.ctxLead')}</span>
              {now.items.map((i) => (
                <Pill key={i.type}>{i.label}</Pill>
              ))}
            </span>
          ) : (
            <span className={styles.dim}>{t('interp.now.noCtx')}</span>
          )
        }
        end={
          clearable.length > 0 && (
            <Btn size="sm" icon="del" onClick={() => onClear(clearable.map((i) => i.type))}>
              {t('common:actions.clear')}
            </Btn>
          )
        }
      />
    </div>
  );
}

/** 理解：用时和失败读数；左边她现在的理解，右边今天每一次理解。 */
export function InterpView({
  runs,
  now,
  guess,
  taskUnread,
  selected,
  onSelect,
  onEpisode,
  ...acts
}: { runs: InterpRun[]; now: NowData | null; guess: TaskGuess | null; taskUnread: boolean; selected: string | null; onSelect: (id: string) => void; onEpisode: (id: number) => void } & NowActs) {
  const { t } = useTranslation(['pipeline', 'common']);
  const cols = [
    { key: 'at', label: t('col.time'), width: '76px' },
    { key: 'ms', label: t('col.duration'), width: '60px' },
    { key: 'res', label: t('col.result'), width: '84px' },
    { key: 'piece', label: t('interp.col.piece'), width: 'minmax(0, 1fr)' },
  ];
  // Only a completed run succeeded; a running one has no duration yet.
  const ok = runs.filter((r) => r.outcome === 'completed');
  const fails = runs.filter((r) => r.outcome !== 'completed' && r.outcome !== 'running').length;
  const p50 = median(ok.map((r) => r.durationMs));
  const rows: GameTableRow[] = runs.map((r) => {
    const running = r.outcome === 'running';
    const failed = !running && r.outcome !== 'completed';
    const ep = r.episodeId;
    return {
      id: r.id,
      ...(failed ? { tone: 'fail' as const } : running ? { tone: 'run' as const } : {}),
      cells: {
        at: <span className="num">{formatClock(r.at, { seconds: true })}</span>,
        ms: <span className="num">{running ? '—' : formatMs(r.durationMs)}</span>,
        res: <StatusLamp {...runLamp(r.outcome)} />,
        piece: failed ? <span className={styles.bad}>{runError(r.error) ?? runState(r.outcome) ?? t('model.why.interpFailed')}</span> : (r.piece ?? '—'),
      },
      ...(ep != null
        ? {
            end: (
              <span className={styles.rowAct}>
                <Btn size="sm" variant="ghost" onClick={() => onEpisode(ep)}>
                  {t('interp.timeline')}
                </Btn>
              </span>
            ),
          }
        : {}),
    };
  });
  return (
    <>
      {runs.length > 0 && (
        <Reads
          cells={[
            { value: p50 == null ? '—' : (p50 / 1000).toFixed(1), unit: p50 == null ? undefined : 's', label: t('read.median') },
            { value: fails, label: t('common:status.failed'), tone: fails > 0 ? 'bad' : 'ink' },
            { value: <span className={styles.mono}>{runs[0]?.model ?? '—'}</span>, label: t('col.model'), tone: 'ink', opt: true },
          ]}
        />
      )}
      <div className={styles.cols}>
        <Panel title={t('interp.current')} micro="CURRENT">
          <Now now={now} guess={guess} taskUnread={taskUnread} {...acts} />
        </Panel>
        <Panel title={t('interp.recent')} count={runs.length} micro="INTERPRET LOG">
          {rows.length > 0 ? <GameTable label={t('interp.recent')} columns={cols} endWidth="auto" rows={rows} selected={selected} onSelect={onSelect} /> : <None title={t('interp.none')} icon="kernel" />}
        </Panel>
      </div>
    </>
  );
}
