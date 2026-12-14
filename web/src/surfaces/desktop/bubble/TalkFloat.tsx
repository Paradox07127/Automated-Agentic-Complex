import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { formatClock } from '../../../domain';
import { IconBtn } from '../../../ui/IconBtn';
import { WhiteCapsule } from '../../../ui/game';
import type { SayReplyTo } from '../../../bridge/desktop';
import { StopAct, type ActsProps, type Vote } from './Acts';
import { rowId, type TalkRow } from './useTalkLog';
import bubble from './Bubble.module.css';
import styles from './TalkFloat.module.css';

const VOTES: { value: Vote; icon: 'thumbup' | 'thumbdown' }[] = [
  { value: 'useful', icon: 'thumbup' },
  { value: 'less', icon: 'thumbdown' },
];

/** Her head picture from the shell's active character; null without one (the avatar draws her outline). */
export function useHead(): string | null {
  const [head, setHead] = useState<string | null>(null);
  useEffect(() => {
    const bridge = getBridge();
    if (!bridge.capabilities.avatar) return;
    let alive = true;
    void bridge.character.list().then((list) => { if (alive) setHead(list.find((c) => c.active)?.head ?? null); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return head;
}

/** The log keeps to its newest row unless scrolled up; scrolled, its top fades. */
export function usePinned<T extends HTMLElement>(dep: unknown): { ref: RefObject<T | null>; faded: boolean; onScroll: () => void } {
  const ref = useRef<T>(null);
  const pinned = useRef(true);
  const [faded, setFaded] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current!;
    if (pinned.current) el.scrollTop = el.scrollHeight;
    setFaded(el.scrollTop > 0);
  }, [dep]);
  return {
    ref,
    faded,
    onScroll: () => {
      const el = ref.current!;
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 2;
      setFaded(el.scrollTop > 0);
    },
  };
}

/**
 * The comm window's title bar (the game's SNS head): her name on the dark bar, then the cyan block with her status mark
 * and the striped end cap; the three short colour bars under its right end. The name moves the panel.
 */
export function TalkHead({ name, speaking, tools }: { name: string; speaking: boolean; tools?: ReactNode }) {
  return (
    <>
      <div className={styles.head}>
        <p className={styles.name} data-drag="">
          <span>{name}</span>
        </p>
        {tools}
        <span className={styles.st} data-speaking={speaking ? '' : undefined} aria-hidden="true">
          <svg viewBox="0 0 64 30" width="64" height="30">
            <circle cx="11" cy="9" r="6" />
            <path d="M1 29c0-7 4-11 10-11s10 4 10 11z" />
            <path className={styles.arc} d="M30 9c3 3 3 9 0 12" />
            <path className={styles.arc} d="M37 5c6 5 6 15 0 20" />
            <path className={styles.arc} d="M44 1c9 8 9 20 0 28" />
          </svg>
        </span>
        <span className={styles.cap} aria-hidden="true" />
      </div>
      <span className={styles.cmy} aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    </>
  );
}

/** A round head: hers from `head` or her outline, the user's an outline; a white ring in a dark one. */
function Avatar({ who, head }: { who: 'her' | 'you'; head: string | null }) {
  return (
    <span className={styles.av} data-who={who} aria-hidden="true">
      {who === 'her' && head && <img src={head} alt="" />}
    </span>
  );
}

/** One row: a head on the first of a run by the same speaker, her bubble on the left, the user's on the right. */
export function TalkLine({ who, first, head, of, live, children }: { who: 'her' | 'you'; first: boolean; head: string | null; of?: SayReplyTo['kind']; live?: boolean; children: ReactNode }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <div className={styles.row} data-who={who} data-talk-row="" data-live={live ? '' : undefined}>
      {first ? <Avatar who={who} head={head} /> : <span className={styles.gap} aria-hidden="true" />}
      <div className={styles.bub} data-of={of}>
        {who === 'you' && <span className={bubble.sr}>{t('bubble.you')}</span>}
        {of === 'thought' && <span className={styles.tag} aria-hidden="true">{t('bubble.think')}</span>}
        {children}
      </div>
    </div>
  );
}

/** Whether row `i` starts a run by its speaker. */
export const firstOf = (who: (i: number) => string | null, i: number) => i === 0 || who(i - 1) !== who(i);

export interface TalkFloatProps {
  name: string;
  head: string | null;
  /** Her lines and thoughts and the user's lines, oldest first; `current` among them. */
  rows: readonly TalkRow[];
  /** The id of what she says now: its row shows `live`. */
  current: string;
  live: ReactNode;
  /** An earlier line of hers opens whole in the 通讯窗. */
  onOpen: (row: Extract<TalkRow, { kind: 'her' }>) => void;
  onReply: () => void;
  /** 有用 and 少说点 on what she says now. */
  vote: ActsProps['vote'];
  onStop: (() => void) | null;
  /** ✕ on the panel's top right corner. */
  close: ReactNode;
  speaking: boolean;
  /** Under the rows: the one next step, notices and errors. */
  notes: ReactNode;
}

/**
 * The talk float, once she has said two or more lately: the comm window's title bar, her lines and the user's in bubbles
 * with heads, five or so in view and the rest scrolled up; under a white rule the time and count, 回复 and the votes.
 * 回复 turns it into the 通讯窗 in place.
 */
export function TalkFloat({ name, head, rows, current, live, onOpen, onReply, vote, onStop, close, speaking, notes }: TalkFloatProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const log = usePinned<HTMLDivElement>(rows);
  const who = (i: number) => rows[i]?.kind ?? null;
  const hers = rows.filter((r) => r.kind === 'her').length;
  return (
    <section className={styles.frame} aria-label={name} data-talk="" data-region="">
      <TalkHead name={name} speaking={speaking} />
      <div className={styles.panel} data-talk-panel="">
        <div className={styles.x}>{close}</div>
        <div ref={log.ref} className={styles.log} data-fade={log.faded ? '' : undefined} onScroll={log.onScroll} role="log">
          {rows.map((r, i) => {
            const id = rowId(r);
            const first = firstOf(who, i);
            if (r.kind === 'you') return <TalkLine key={id} who="you" first={first} head={head}>{r.text}</TalkLine>;
            if (id === current) return <TalkLine key={id} who="her" first={first} head={head} of={r.of} live>{live}</TalkLine>;
            return (
              <TalkLine key={id} who="her" first={first} head={head} of={r.of}>
                <button type="button" className={styles.past} data-past="" aria-label={t('bubble.expandPast', { text: r.bar.text })} onClick={() => onOpen(r)}>
                  {r.bar.text}
                </button>
              </TalkLine>
            );
          })}
        </div>
        {notes}
        <div className={styles.foot}>
          <p className={styles.meta}>{t('bubble.talkMeta', { time: formatClock(rows[0]?.at ?? Date.now()), count: hers })}</p>
          <div className={styles.acts} data-bubble-acts="">
            <WhiteCapsule label={t('bubble.reply')} icon="send" onClick={onReply} />
            {onStop && <StopAct onStop={onStop} />}
            {vote &&
              VOTES.map(({ value, icon }) => {
                const label = t(`bubble.vote.${value}`);
                return (
                  <IconBtn key={value} icon={icon} shape="round" label={vote.sent === value ? t('bubble.vote.sent', { label }) : label} pressed={vote.sent === value} disabled={vote.sent != null} onClick={() => vote.send(value)} />
                );
              })}
          </div>
        </div>
      </div>
    </section>
  );
}
