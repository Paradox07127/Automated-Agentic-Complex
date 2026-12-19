import { Fragment, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Btn, StatusTag } from '../../ui';
import { DeckBar, GameSeg } from '../../ui/game';
import { useClock, type PlayClock } from './useMotions';
import styles from './Commit.module.css';

export interface SaveNoteProps {
  offline: boolean;
  /** Unsaved switches. */
  n: number;
}

/** Where the switch drafts stand: read-only, n changed, or none. */
export function SaveNote({ offline, n }: SaveNoteProps) {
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
  return null;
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
  /** The picked motion's name, for 「选中 X」; null when none is picked. */
  now?: string | null;
  /** 生成's deck: no speed or play mode, and the key is white (that page's yellow key is 生成). */
  simple?: boolean;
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
  /** 0–1 of the desktop play, the yellow line on the deck's top edge; null draws none. */
  progress: number | null;
  /** A play the page times itself: its progress, in place of `progress`. */
  clock?: PlayClock | null;
  /** The desktop play's player; while it is there it stands where 速度 and 播放方式 were. */
  transport?: ReactNode;
}

const SPEEDS = ['0.5', '1', '2'].map((s) => ({ value: s, label: `${s}×` }));

/** 动作页面板下的操作台：「选中 X」、速度、播放方式（桌面播放时换成播放器），最右黄色「桌面预览」（循环时换成停止）。
 *  开发者模式下有没保存的开关时，换成改了哪些、撤销、保存。 */
export function Commit(p: CommitProps) {
  const { t } = useTranslation(['character', 'common']);
  const progress = useClock(p.clock) ?? p.progress;
  const n = p.changes.length;
  const off = p.blocked != null;
  const lock = p.lock != null ? { disabledReason: p.lock } : {};
  const now = p.offline ? (
    <span className={styles.ro}>
      <SaveNote offline n={n} />
    </span>
  ) : n > 0 ? (
    <span className={styles.st} title={p.changes.map((c) => `${c.label} ${c.on ? t('commit.toOn') : t('commit.toOff')}`).join(' │ ')}>
      <Trans t={t} i18nKey="commit.changed" count={n} components={{ num: <b className={styles.n} /> }} />
      <span className={styles.l}>
        {p.changes.map((c, i) => (
          <Fragment key={c.label + i}>
            {i > 0 && ' │ '}
            <b>{c.label}</b> {c.on ? t('commit.toOn') : t('commit.toOff')}
          </Fragment>
        ))}
      </span>
    </span>
  ) : p.now ? (
    <span title={p.now}>
      <Trans t={t} i18nKey="commit.selected" values={{ name: p.now }} components={{ b: <b /> }} />
    </span>
  ) : (
    t('commit.noSel')
  );
  const saving = n > 0 && !p.offline;
  // One yellow key: 生成's own is 生成, and 保存 takes it while switches wait to be saved.
  const variant = p.simple || saving ? 'ghost' : 'primary';
  const key = p.looping ? (
    <Btn variant={variant} size="deck" tail="stop" onClick={p.onStop}>
      {t('common:actions.stop')}
    </Btn>
  ) : (
    <Btn variant={variant} size="deck" go disabled={off} {...(p.blocked ? { disabledReason: p.blocked } : {})} onClick={p.onPlay}>
      {p.hidden ? t('commit.showAndPreview') : t('commit.preview')}
    </Btn>
  );
  return (
    <div className={styles.deck} data-commit="" data-switch="band">
      <DeckBar label={t('commit.preview')} now={now} {...(progress != null ? { progress } : {})} looping={p.looping}>
        {saving ? (
          // Unsaved switches (开发者模式 only): 撤销 and 保存 stand where 速度 and 播放方式 were.
          <>
            <Btn size="sm" disabled={p.lock != null} {...lock} onClick={p.onUndo}>
              {t('common:actions.undo')}
            </Btn>
            <Btn variant="primary" size="deck" loading={p.saving} disabled={p.lock != null} {...lock} onClick={p.onSave}>
              {t('common:actions.save')}
            </Btn>
            {key}
          </>
        ) : (
          <>
            {!p.simple &&
              (p.transport || (
                <>
                  <GameSeg label={t('commit.speed')} width={126} value={p.speed} onChange={p.onSpeed} disabled={off || p.oneSpeed} options={SPEEDS} />
                  <GameSeg
                    label={t('commit.mode')}
                    width={96}
                    value={p.loop ? 'loop' : 'once'}
                    onChange={(v) => p.onLoop(v === 'loop')}
                    options={[
                      { value: 'once', label: t('commit.once') },
                      { value: 'loop', label: t('commit.loop'), disabled: !p.canLoop, ...(p.canLoop ? {} : { title: t('commit.noLoop') }) },
                    ]}
                  />
                </>
              ))}
            {key}
          </>
        )}
      </DeckBar>
    </div>
  );
}
