import { Fragment, useRef, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Btn, StatusTag } from '../../ui';
import { ActionBar, GameSeg } from '../../ui/game';
import { useCompactScene } from './compact';
import { useClock, type PlayClock } from './useMotions';
import styles from './Commit.module.css';

export interface SaveNoteProps {
  offline: boolean;
  /** Unsaved switches. */
  n: number;
  sparse: boolean;
}

/** Where the switch drafts stand: read-only, n changed, or none. */
export function SaveNote({ offline, n, sparse }: SaveNoteProps) {
  const { t } = useTranslation('character');
  if (offline)
    return (
      <>
        <StatusTag state="unreachable" label={t('commit.offline')} />
        <span className={styles.cap}>{t('commit.readOnly')}</span>
      </>
    );
  if (n > 0)
    return (
      <>
        <span>
          <Trans t={t} i18nKey="commit.changed" count={n} components={{ num: <span className={styles.num} /> }} />
        </span>
      </>
    );
  return sparse ? <span className={styles.cap}>{t('commit.sparse')}</span> : null;
}

export interface CommitProps {
  offline: boolean;
  /** Why 撤销 and 保存 are off (切换中); null when they are not. */
  lock: string | null;
  /** The unsaved switches in table order: the name and the value it goes to. */
  changes: Array<{ label: string; on: boolean }>;
  saving: boolean;
  onUndo: () => void;
  onSave: () => void;
  speed: string;
  onSpeed: (s: string) => void;
  /** The motion has BGM: 1× only, the speed control is off. */
  oneSpeed: boolean;
  /** Why the preview cannot run; null when it can. */
  blocked: string | null;
  hidden?: boolean;
  onPlay: () => void;
  /** 播放方式: true loops the desktop preview and the stage's live preview. */
  loop: boolean;
  onLoop: (loop: boolean) => void;
  /** `capabilities.actionLoop`. */
  canLoop: boolean;
  /** The desktop loops a motion now: 停止 takes the place of 桌面预览. */
  looping: boolean;
  onStop: () => void;
  /** 0–1 of the desktop play, the yellow line on the bar's top edge; null draws none. */
  progress: number | null;
  /** A play the page times itself: its progress, in place of `progress`. */
  clock?: PlayClock | null;
  /** The desktop play's player; while it is there it stands where 速度 and 播放方式 were. */
  transport?: ReactNode;
}

const SPEEDS = ['0.5', '1', '2'].map((s) => ({ value: s, label: `${s}×` }));

/** 动作页底部动作条：左边桌面预览（循环时换成停止）、速度和播放方式，桌面播放时换成播放器；右边改了哪些、撤销、保存。 */
export function Commit(p: CommitProps) {
  const { t } = useTranslation(['character', 'common']);
  const ref = useRef<HTMLDivElement>(null);
  const size = useCompactScene(ref) ? 'compact' : 'normal';
  const progress = useClock(p.clock) ?? p.progress;
  const n = p.changes.length;
  const off = p.blocked != null;
  const right = p.offline ? (
    <span className={styles.ro} data-theme="dark">
      <SaveNote offline n={n} sparse={false} />
    </span>
  ) : n > 0 ? (
    <>
      <span className={styles.st}>
        <span className={styles.h}>
          <Trans t={t} i18nKey="commit.changed" count={n} components={{ num: <b className={styles.n} /> }} />
        </span>
        <span className={styles.l}>
          {p.changes.map((c, i) => (
            <Fragment key={c.label + i}>
              {i > 0 && ' │ '}
              <b>{c.label}</b> {c.on ? t('commit.toOn') : t('commit.toOff')}
            </Fragment>
          ))}
        </span>
      </span>
      <Btn icon="refresh" disabled={p.lock != null} {...(p.lock != null ? { disabledReason: p.lock } : {})} onClick={p.onUndo}>
        {t('common:actions.undo')}
      </Btn>
      <Btn variant="primary" loading={p.saving} disabled={p.lock != null} {...(p.lock != null ? { disabledReason: p.lock } : {})} onClick={p.onSave}>
        {t('common:actions.save')}
      </Btn>
    </>
  ) : undefined;
  return (
    <div ref={ref} className={styles.deck} data-commit="" data-switch="band">
      <ActionBar
        label={t('commit.preview')}
        {...(progress != null ? { progress } : {})}
        looping={p.looping}
        left={
          <span className={styles.left}>
            {p.looping ? (
              <Btn icon="stop" onClick={p.onStop}>
                {t('common:actions.stop')}
              </Btn>
            ) : (
              <Btn variant="secondary" icon="play" disabled={off} {...(p.blocked ? { disabledReason: p.blocked } : {})} onClick={p.onPlay}>
                {p.hidden ? t('commit.showAndPreview') : t('commit.preview')}
              </Btn>
            )}
            {p.transport || (
              <>
                <GameSeg variant="setting" label={t('commit.speed')} caption={t('commit.speedCaption')} size={size} value={p.speed} onChange={p.onSpeed} disabled={off || p.oneSpeed} options={SPEEDS} />
                <GameSeg
                  variant="setting"
                  label={t('commit.mode')}
                  caption={t('commit.mode')}
                  size={size}
                  value={p.loop ? 'loop' : 'once'}
                  onChange={(v) => p.onLoop(v === 'loop')}
                  options={[
                    { value: 'once', label: t('commit.once') },
                    { value: 'loop', label: t('commit.loop'), disabled: !p.canLoop, ...(p.canLoop ? {} : { title: t('commit.noLoop') }) },
                  ]}
                />
              </>
            )}
          </span>
        }
        {...(right ? { right: <span className={styles.right}>{right}</span> } : {})}
      />
    </div>
  );
}
