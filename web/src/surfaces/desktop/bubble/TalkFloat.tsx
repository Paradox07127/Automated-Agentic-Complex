import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { gameClips } from '../../../design/gameClips.generated';
import { formatClock } from '../../../../../protocol/ui-bridge/time.mts';
import { messageBlocks } from '../../../features/message';
import { useGameClip } from '../../../ui/fx/useGameClip';
import { Btn } from '../../../ui/Btn';
import { IconBtn } from '../../../ui/IconBtn';
import { Bubble, CommFloat } from '../../../ui/game';
import type { SayReplyTo } from '../../../bridge/desktop';
import { StopAct, VOTES, type ActsProps } from './Acts';
import { rowId, type TalkRow } from './useTalkLog';
import bubble from './Bubble.module.css';
import styles from './TalkFloat.module.css';

/** Her head picture from the shell's active character; null without one (the bubble's head shows the first character of her name, or a person icon without a name). */
export function useHead(): string | null {
  const [head, setHead] = useState<string | null>(null);
  useEffect(() => {
    const bridge = getBridge();
    if (!bridge.capabilities.avatar) return;
    let alive = true;
    void bridge.character.list().then((list) => { if (alive) setHead(list.find((c) => c.active)?.head ?? null); }).catch((e: unknown) => console.error('bubble: character list failed', e));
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
    // The 通讯窗 draws no log until something is said.
    const el = ref.current;
    if (!el) return;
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

/** One row in the shared chat bubble: her head on the first of a run of hers, her bubble on the left, the user's on the
 *  right without a head, a thought dashed. It comes in as a chat row does in the game's chat panel. */
export function TalkLine({ who, first, head, name, of, live, children }: { who: 'her' | 'you'; first: boolean; head: string | null; name: string; of?: SayReplyTo['kind']; live?: boolean; children: ReactNode }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.snsCellIn, ref, { autoplay: true });
  return (
    <div ref={ref} className={styles.row} data-who={who} data-talk-row="" data-live={live ? '' : undefined} data-g="cell">
      <Bubble kind={who === 'you' ? 'me' : of === 'thought' ? 'think' : 'her'} head={who === 'you' ? false : (head ?? undefined)} name={name} first={first}>
        <div className={styles.say} data-of={of} data-g="cellBody">
          {who === 'you' && <span className={bubble.sr}>{t('bubble.you')}</span>}
          {of === 'thought' && <span className={styles.tag} aria-hidden="true">{t('bubble.think')}</span>}
          {children}
        </div>
      </Bubble>
    </div>
  );
}

/** An earlier line of hers; read again only when its words change, not for each new piece of the current line. */
const PastText = memo(function PastText({ text }: { text: string }) {
  return <>{messageBlocks(text, false, false)}</>;
});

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
  /** 在对话页打开 under a long reply: that turn in the main window's 对话. */
  onRead: (turn: string) => void;
}

/** A reply that reads better wide: a table, code, or more than about five lines. */
export const isLong = (text: string) => [...text].length > 160 || /\n\s*\|/.test(text) || text.includes('```');

/**
 * The talk float, once she has said two or more lately: the comm window's title bar, her lines and the user's in bubbles
 * with heads, five or so in view and the rest scrolled up; under a white rule one row: the time and count on the left,
 * 回复 and the votes on the right. 回复 turns it into the 通讯窗 in place. It comes in as the game's chat panel does
 * (the title bar and the panel drop in).
 */
export function TalkFloat({ name, head, rows, current, live, onOpen, onReply, vote, onStop, close, speaking, notes, onRead }: TalkFloatProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const frame = useRef<HTMLElement>(null);
  useGameClip(gameClips.snsBasicIn, frame, { autoplay: true });
  const log = usePinned<HTMLDivElement>(rows);
  const who = (i: number) => rows[i]?.kind ?? null;
  const hers = rows.filter((r) => r.kind === 'her').length;
  const now = rows.find((r) => rowId(r) === current);
  const wide = now?.kind === 'her' && isLong(now.bar.text);
  return (
    <CommFloat
      ref={frame}
      name={name}
      speaking={speaking}
      close={close}
      wide={wide}
      g={{ head: 'title', body: 'tabs' }}
      aria-label={name}
      data-talk=""
      data-region=""
      foot={
        <>
          <p className={styles.meta}>{t('bubble.talkMeta', { time: formatClock(rows[0]?.at ?? Date.now()), count: hers })}</p>
          <div className={styles.acts} data-bubble-acts="">
            {wide && now.of === 'line' && (
              <Btn size="sm" icon="g-chat" onClick={() => onRead(current)}>
                {t('bubble.openInChat')}
              </Btn>
            )}
            <Btn size="sm" icon="send" onClick={onReply}>
              {t('bubble.reply')}
            </Btn>
            {onStop && <StopAct onStop={onStop} />}
            {vote &&
              VOTES.map(({ value, icon }) => {
                const label = t(`bubble.vote.${value}`);
                return (
                  <IconBtn key={value} icon={icon} shape="round" label={vote.sent === value ? t('bubble.vote.sent', { label }) : label} pressed={vote.sent === value} disabled={vote.sent != null} onClick={() => vote.send(value)} />
                );
              })}
          </div>
        </>
      }
    >
      <div ref={log.ref} className={styles.log} data-fade={log.faded ? '' : undefined} onScroll={log.onScroll} role="log">
        {rows.map((r, i) => {
          const id = rowId(r);
          const first = firstOf(who, i);
          if (r.kind === 'you') return <TalkLine key={id} who="you" first={first} head={head} name={name}>{r.text}</TalkLine>;
          if (id === current) return <TalkLine key={id} who="her" first={first} head={head} name={name} of={r.of} live>{live}</TalkLine>;
          return (
            <TalkLine key={id} who="her" first={first} head={head} name={name} of={r.of}>
              <button type="button" className={styles.past} data-past="" aria-label={t('bubble.expandPast', { text: r.bar.text })} onClick={() => onOpen(r)}>
                <PastText text={r.bar.text} />
              </button>
            </TalkLine>
          );
        })}
      </div>
      {notes}
    </CommFloat>
  );
}
