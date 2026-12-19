import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import type { Message, Question } from '../../domain';
import { formatClock } from '../../domain';
import i18next, { intlLocale } from '../../i18n';
import { Btn } from '../../ui';
import { TimeMark } from '../../ui/game';
import type { MessageMenuProps } from './MessageMenu';
import { navigate } from '../../shell/nav';
import { SideMessage } from './SideMessage';
import { TextMessage, type TextMessageProps } from './TextMessage';
import { ToolRow } from './ToolRow';
import type { TiMem } from './turnTrace';
import styles from './Chat.module.css';
import msg from './Messages.module.css';

/** Quiet before a message that puts a time line above it; the page draws the first one. */
const GAP_MS = 10 * 60_000;

/** 「今天 17:58」 or 「11月02日 10:12」. */
function timeLine(at: number, now: number) {
  const d = new Date(at);
  if (d.toDateString() === new Date(now).toDateString()) return i18next.t('chat:stream.todayAt', { time: formatClock(at) });
  return `${d.toLocaleDateString(intlLocale(), { month: 'short', day: '2-digit' })} ${formatClock(at)}`;
}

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

/** Keys by turn or request id; the user's lines and side replies have none, so time and text, told apart by their order. */
function keysOf(messages: Message[]): string[] {
  const seen = new Map<string, number>();
  return messages.map((m) => {
    const base = m.kind === 'ai' && m.turn_id ? `ai:${m.turn_id}` : m.kind === 'question' ? `q:${m.question_id}` : `${m.kind}:${'at' in m ? m.at : ''}:${'text' in m ? m.text : m.kind === 'tool' ? m.label : ''}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}#${n}`;
  });
}

/** Where a quoted line sits in the stream; `turn_id` is her reply's turn, absent on the user's line. */
export interface QuoteFrom {
  kind: 'me' | 'ai';
  at: number;
  turn_id?: string;
}

export interface MessageListProps extends Omit<MessageMenuProps, 'onQuote'> {
  messages: Message[];
  roleName: string;
  /** This topic's waiting requests: one line at the first leads to them on the tasks page. */
  requests?: Question[];
  /** Active character id and the names of all; a reply by another character is signed with its name. */
  roleId?: string | null;
  names?: Record<string, string>;
  /** Her head picture (the active character's); other speakers and a missing picture show a grey square. */
  headUrl?: string;
  now: number;
  /** Foreground task of this conversation. */
  frontTitle: string | null;
  /** Per reply turn_id: the facts it used and the facts it added. */
  memsOf: (turnId: string | undefined) => { mems: TiMem[]; learned: TiMem[] };
  /** Why a stored failed turn failed, when agentd's error log still has it. */
  failureOf?: (turnId: string) => TextMessageProps['failure'];
  /** 引用回复 on the user's line or her reply; absent offers none. */
  onQuote?: (text: string, from: QuoteFrom) => void;
  /** The turn a link points at: its reply is marked. */
  selectedTurn?: string | null;
  /** Opens the foreground task on the tasks page. */
  onFront: () => void;
  onQueueSide: (text: string) => void;
  /** Why 派发任务 is off, else null. */
  queueOff?: string | null;
  /** An empty conversation offers example questions; a click puts one in the composer. Absent offers none. */
  onExample?: (text: string) => void;
}

/** The conversation stream; every entry kind of `Message` maps to one component, with a time line after a long quiet. */
export function MessageList(p: MessageListProps) {
  const { t } = useTranslation(['chat', 'common']);
  const { messages, roleName, requests = [], roleId, names = {}, headUrl, now, onQuote, onOpenTrace } = p;
  const menu = { onOpenTrace };
  const quoting = (from: QuoteFrom) => (onQuote ? { onQuote: (text: string) => onQuote(text, from) } : {});
  const lastReply = messages.reduce((acc, m, i) => (m.kind === 'ai' || m.kind === 'side' ? i : acc), -1);
  const toolMax = Math.max(1, ...messages.map((m) => (m.kind === 'tool' ? m.ms : 0)));
  let prevAt: number | null = null;
  const gap = messages.map((m) => {
    if (!('at' in m) || m.at == null) return null;
    const show = prevAt != null && m.at - prevAt >= GAP_MS;
    prevAt = m.at;
    return show ? m.at : null;
  });
  // Who speaks each entry; tool rows and the requests line do not break a speaker's run, a time line does.
  const speaker = (m: Message) => (m.kind === 'me' ? 'me' : m.kind === 'ai' ? (m.character_id ?? roleId ?? '') : m.kind === 'side' ? (roleId ?? '') : null);
  let last: string | null = null;
  const first = messages.map((m, i) => {
    if (gap[i] != null) last = null;
    const s = speaker(m);
    if (s == null) return false;
    const f = s !== last;
    last = s;
    return f;
  });
  if (messages.length === 0 && p.onExample) return <Examples onPick={p.onExample} />;
  const firstAsk = messages.find((m) => m.kind === 'question')?.question_id;
  const row = (m: Message, i: number) => {
    switch (m.kind) {
      case 'me':
        return <TextMessage mine at={m.at} text={m.text} roleName={roleName} first={first[i]} {...menu} {...quoting({ kind: 'me', at: m.at })} />;
      case 'ai': {
        const other = m.character_id != null && roleId != null && m.character_id !== roleId;
        const { mems, learned } = p.memsOf(m.turn_id);
        return (
          <TextMessage
            mine={false}
            at={m.at}
            text={m.text}
            roleName={other ? (names[m.character_id!] ?? t('common:nav.operator')) : roleName}
            headUrl={other ? undefined : headUrl}
            first={first[i]}
            latest={i === lastReply}
            state={m.state}
            failure={m.state === 'failed' && m.turn_id ? p.failureOf?.(m.turn_id) : null}
            source={m.source}
            mems={mems}
            learned={learned}
            turnId={m.turn_id}
            selected={m.turn_id != null && m.turn_id === p.selectedTurn}
            {...menu}
            {...quoting({ kind: 'ai', at: m.at, ...(m.turn_id ? { turn_id: m.turn_id } : {}) })}
          />
        );
      }
      case 'side':
        return (
          <SideMessage
            at={m.at}
            text={m.text}
            streaming={m.streaming && i === lastReply}
            roleName={roleName}
            headUrl={headUrl}
            first={first[i]}
            frontTitle={p.frontTitle}
            onFront={p.onFront}
            onQueue={() => p.onQueueSide(m.text)}
            queueOff={p.queueOff}
            {...menu}
          />
        );
      case 'tool':
        return <ToolRow label={m.label} ms={m.ms} summary={m.summary} code={m.code} sessionAllowed={m.sessionAllowed} maxMs={toolMax} />;
      case 'question': {
        // The first waiting request carries the line for all of them.
        const r = requests.find((x) => x.id === m.question_id);
        if (!r || m.question_id !== firstAsk) return null;
        return (
          <div className={msg.msg} data-kind="asks">
            <span className={msg.foot}>
              <Btn variant="ghost" size="sm" tail="chev" onClick={() => navigate(r.job_id ? { page: 'tasks', sel: `job:${r.job_id}` } : { page: 'tasks' })}>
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
      {messages.map((m, i) => (
        <Fragment key={keys[i]}>
          {gap[i] != null && <TimeMark>{timeLine(gap[i], now)}</TimeMark>}
          {row(m, i)}
        </Fragment>
      ))}
    </>
  );
}
