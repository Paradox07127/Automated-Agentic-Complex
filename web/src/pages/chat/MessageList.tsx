import { Fragment, memo, useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { Message, Question } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import i18next, { intlLocale } from '../../i18n';
import { Btn } from '../../ui';
import { TimeMark } from '../../ui/game';
import { navigate } from '../../shell/nav';
import { TextMessage, type TextMessageProps } from './TextMessage';
import { ToolRow } from './ToolRow';
import styles from './Chat.module.css';
import msg from './Messages.module.css';

/** Quiet before a message that puts a time line above it; the page draws the first one. */
const GAP_MS = 10 * 60_000;

/** 「今天 17:58」 or 「11月02日 10:12」. */
export function timeLine(at: number, nowDay: string) {
  const d = new Date(at);
  if (d.toDateString() === nowDay) return i18next.t('chat:stream.todayAt', { time: formatClock(at) });
  return `${d.toLocaleDateString(intlLocale(), { month: 'short', day: '2-digit' })} ${formatClock(at)}`;
}

const TimeLine = memo(function TimeLine({ at, nowDay }: { at: number; nowDay: string; lang: string }) {
  return <TimeMark>{timeLine(at, nowDay)}</TimeMark>;
});

const EXAMPLES = ['morning', 'tired', 'dinner'] as const;

/** Example lines for a conversation with nothing in it yet; a click puts one in the composer. */
export function Examples({ onPick }: { onPick: (text: string) => void }) {
  const { t } = useTranslation('chat');
  return (
    <div className={styles.examples}>
      {EXAMPLES.map((id) => (
        <Btn key={id} size="sm" variant="secondary" onClick={() => onPick(t(`examples.${id}`))}>
          {t(`examples.${id}`)}
        </Btn>
      ))}
    </div>
  );
}

const LINE = '[data-bub][tabindex]';
const KEY = 'button:not(:disabled), a[href]';

/** ↑ / ↓ in the message area, which is one Tab stop: from the area to its last line or first, from a line or a button in the
 *  area to the line or button before or after it. */
export function walkLines(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  const lines = [...e.currentTarget.querySelectorAll<HTMLElement>(LINE)];
  const stops = [...e.currentTarget.querySelectorAll<HTMLElement>(`${LINE}, ${KEY}`)];
  const at = stops.indexOf(e.target as HTMLElement);
  // A key in a line's menu or a field is theirs.
  if (at < 0 && e.target !== e.currentTarget) return;
  const up = e.key === 'ArrowUp';
  const next = at < 0 ? (up ? lines.at(-1) : lines[0]) : stops[at + (up ? -1 : 1)];
  if (!next) return;
  e.preventDefault();
  next.focus();
}

/** The buttons and links in `area` (shown while `shown`) take no Tab stop of their own: the area is one, and walkLines reaches them. */
export function useOneTabStop(area: RefObject<HTMLElement | null>, shown: boolean) {
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const off = () => el.querySelectorAll<HTMLElement>(`${KEY}, [tabindex="0"]`).forEach((k) => (k.tabIndex = -1));
    off();
    const watch = new MutationObserver(off);
    watch.observe(el, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [shown]);
}

/** Keys by turn or request id; the user's lines have none, so time and text, told apart by their order. */
function keysOf(messages: Message[]): string[] {
  const seen = new Map<string, number>();
  return messages.map((m) => {
    const base = m.kind === 'ai' && m.turn_id ? `ai:${m.turn_id}` : m.kind === 'question' ? `q:${m.question_id}` : `${m.kind}:${'at' in m ? m.at : ''}:${'text' in m ? m.text : m.kind === 'tool' ? m.label : ''}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}#${n}`;
  });
}

export interface MessageListProps extends Pick<TextMessageProps, 'roleName' | 'headUrl' | 'textOnly' | 'onQuote' | 'onOpenTrace'> {
  messages: Message[];
  /** This topic's waiting requests: one line at the first leads to them on the tasks page. */
  requests: Question[];
  /** Active character id and the names of all; a reply by another character is signed with its name. */
  roleId: string | null;
  names: Record<string, string>;
  now: number;
  /** Per reply turn_id: the facts it used and the facts it added; the same arrays every time, or its row is drawn again. */
  memsOf: (turnId: string | undefined) => Pick<TextMessageProps, 'mems' | 'learned'>;
  /** Why a stored failed turn failed. */
  failureOf: (turnId: string) => TextMessageProps['failure'];
  /** The turn a link points at: its reply is marked. */
  selectedTurn: string | null;
  /** Offers example lines in an empty conversation. */
  onExample?: (text: string) => void;
}

/** One day's rows, skipped whole at the height they have while far off screen. The day is laid out again well before it comes near:
 *  its rows then take their real heights one by one, which scroll anchoring holds the text still for; a day at once it does not. */
function Day({ rows, children }: { rows: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const near = new IntersectionObserver(([e]) => {
      if (!e!.isIntersecting) el.style.containIntrinsicBlockSize = `${el.offsetHeight}px`;
      el.style.contentVisibility = e!.isIntersecting ? '' : 'auto';
    }, { scrollMargin: '3000px 0px' });
    near.observe(el);
    return () => {
      near.disconnect();
      // Rows an older page adds are not in the height it was skipped at, and a jump into it would show the next day.
      el.style.contentVisibility = '';
    };
  }, [rows]);
  return (
    <div ref={ref} className={msg.day}>
      {children}
    </div>
  );
}

/** The conversation stream, with a time line after a long quiet. */
export function MessageList(p: MessageListProps) {
  const { t, i18n } = useTranslation(['chat', 'common']);
  const { messages, roleName, requests, roleId, headUrl, onQuote, onOpenTrace } = p;
  if (messages.length === 0 && p.onExample) return <Examples onPick={p.onExample} />;

  const nowDay = new Date(p.now).toDateString();
  const lastReply = messages.findLastIndex((m) => m.kind === 'ai');
  const firstAsk = messages.find((m) => m.kind === 'question')?.question_id;
  const gap: Array<number | null> = [];
  const first: boolean[] = [];
  let prevAt: number | null = null;
  let lastSpeaker: string | null = null;
  const days: { day: string; from: number }[] = [];
  let latest = 0;
  for (const [i, m] of messages.entries()) {
    const at = ('at' in m ? m.at : null) ?? null;
    // Never back to an earlier day, whose key is taken.
    latest = Math.max(latest, at ?? 0);
    const day = new Date(latest).toDateString();
    if (day !== days.at(-1)?.day) days.push({ day, from: i });
    const quiet = at != null && prevAt != null && at - prevAt >= GAP_MS;
    prevAt = at ?? prevAt;
    gap.push(quiet ? at : null);
    // A head on the first line of each speaker's run only. Tool rows and the requests line do not break a run; another
    // speaker, another character's reply and a time line do.
    if (quiet) lastSpeaker = null;
    const speaker = m.kind === 'me' ? 'me' : m.kind === 'ai' ? `ai:${m.character_id ?? roleId ?? ''}` : null;
    first.push(speaker != null && speaker !== lastSpeaker);
    lastSpeaker = speaker ?? lastSpeaker;
  }
  const row = (m: Message, i: number) => {
    switch (m.kind) {
      case 'me':
        return <TextMessage mine at={m.at} text={m.text} roleName={roleName} first={first[i]!} onQuote={onQuote} />;
      case 'ai': {
        const other = m.character_id != null && roleId != null && m.character_id !== roleId;
        return (
          <TextMessage
            mine={false}
            at={m.at}
            text={m.text}
            roleName={other ? (p.names[m.character_id!] ?? t('common:nav.operator')) : roleName}
            headUrl={other ? undefined : headUrl}
            first={first[i]!}
            latest={i === lastReply}
            textOnly={!!p.textOnly && i === lastReply && m.text.trim() !== ''}
            state={m.state}
            failure={m.state === 'failed' && m.turn_id ? p.failureOf(m.turn_id) : null}
            source={m.source}
            {...p.memsOf(m.turn_id)}
            guideActions={m.guide_actions}
            turnId={m.turn_id}
            selected={m.turn_id != null && m.turn_id === p.selectedTurn}
            onOpenTrace={onOpenTrace}
            onQuote={onQuote}
          />
        );
      }
      case 'tool':
        return <ToolRow label={m.label} />;
      case 'question': {
        // The first waiting request carries the line for all of them.
        const r = m.question_id === firstAsk && requests.find((x) => x.id === firstAsk);
        if (!r) return null;
        return (
          <div className={msg.msg} data-kind="asks">
            <span className={msg.foot}>
              <Btn variant="ghost" size="sm" tail="chev" onClick={() => navigate({ page: 'tasks', sel: r.job_id ? `job:${r.job_id}` : r.id })}>
                {t('stream.asks', { count: requests.length })}
              </Btn>
            </span>
          </div>
        );
      }
    }
  };
  const keys = keysOf(messages);
  return (
    <>
      {days.map(({ day, from }, d) => {
        const to = days[d + 1]?.from;
        return (
          <Day key={day} rows={(to ?? messages.length) - from}>
            {messages.slice(from, to).map((m, k) => {
              const i = from + k;
              return (
                <Fragment key={keys[i]}>
                  {gap[i] != null && <TimeLine at={gap[i]} nowDay={nowDay} lang={i18n.language} />}
                  {row(m, i)}
                </Fragment>
              );
            })}
          </Day>
        );
      })}
    </>
  );
}
