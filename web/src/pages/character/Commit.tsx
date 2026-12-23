import { Fragment, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Btn, StatusTag } from '../../ui';
import { DeckBar, GameSeg } from '../../ui/game';
import { useClock, type PlayClock } from './useMotions';
import styles from './Commit.module.css';

export function SaveNote({ n }: { n: number }) {
  const { t } = useTranslation('character');
  return (
    <span>
      <Trans t={t} i18nKey="commit.changed" count={n} components={{ num: <span className={styles.num} /> }} />
    </span>
  );
}

interface CommitProps {
  offline: boolean;
  /** Why 撤销 and 保存 are off (切换中); null when they are not. */
  lock: string | null;
  changes: Array<{ label: string; on: boolean }>;
  saving: boolean;
  onUndo: () => void;
  onSave: () => void;
  now?: string | null;
  simple?: boolean;
  speed: string;
  onSpeed: (s: string) => void;
  oneSpeed: boolean;
  /** Why the preview cannot run; null when it can. */
  blocked: string | null;
  hidden?: boolean;
  onPlay: () => void;
  loop: boolean;
  onLoop: (loop: boolean) => void;
  canLoop: boolean;
  looping: boolean;
  onStop: () => void;
  /** 0–1 of the desktop play, the yellow line on the deck's top edge; null draws none. */
  progress: number | null;
  clock?: PlayClock | null;
  transport?: ReactNode;
}

const SPEEDS = ['0.5', '1', '2'].map((s) => ({ value: s, label: `${s}×` }));

export function Commit(p: CommitProps) {
  const { t } = useTranslation(['character', 'common']);
  const progress = useClock(p.clock) ?? p.progress;
  const n = p.changes.length;
  const off = p.blocked != null;
  const lock = { disabled: p.lock != null, disabledReason: p.lock ?? undefined };
  const now = p.offline ? (
    <span className={styles.ro}>
      <StatusTag state="unreachable" label={t('commit.offline')} />
      <span className={styles.cap}>{t('commit.readOnly')}</span>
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
  const variant = p.simple || saving ? 'ghost' : 'primary';
  const key = p.looping ? (
    <Btn variant={variant} size="deck" tail="stop" onClick={p.onStop}>
      {t('common:actions.stop')}
    </Btn>
  ) : (
    <Btn variant={variant} size="deck" go disabled={off} disabledReason={p.blocked ?? undefined} onClick={p.onPlay}>
      {p.hidden ? t('commit.showAndPreview') : t('commit.preview')}
    </Btn>
  );
  return (
    <div className={styles.deck} data-commit="" data-switch="band">
      <DeckBar label={t('commit.preview')} now={now} progress={progress} looping={p.looping}>
        {saving ? (
          <>
            <Btn size="sm" {...lock} onClick={p.onUndo}>
              {t('common:actions.undo')}
            </Btn>
            <Btn variant="primary" size="deck" loading={p.saving} {...lock} onClick={p.onSave}>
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
                      { value: 'loop', label: t('commit.loop'), disabled: !p.canLoop, title: p.canLoop ? undefined : t('commit.noLoop') },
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
