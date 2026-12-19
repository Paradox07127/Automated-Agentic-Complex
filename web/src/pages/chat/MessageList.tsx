import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import type { ActiveRun, Message, Question } from '../../domain';
import { formatClock } from '../../domain';
import i18next, { intlLocale } from '../../i18n';
import { Btn } from '../../ui';
import type { MessageMenuProps } from './MessageMenu';
import type { TasksView } from '../tasks/model';
import { QuestionCard } from './QuestionCard';
import { SideMessage } from './SideMessage';
import { TaskCard } from './TaskCard';
import { TextMessage, type TextMessageProps } from './TextMessage';
import { ToolRow } from './ToolRow';
import type { TiMem } from './turnTrace';
import type { OnDeliveryReceipt } from '../../features/delivery';
import styles from './Chat.module.css';
import ms from './Messages.module.css';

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

/** Keys by turn, task or request id; the user's lines and side replies have none, so time and text, told apart by their order. */
function keysOf(messages: Message[]): string[] {
  const seen = new Map<string, number>();
  return messages.map((m) => {
    const base = m.kind === 'ai' && m.turn_id ? `ai:${m.turn_id}` : m.kind === 'task' ? `task:${m.task_id}` : m.kind === 'question' ? `q:${m.question_id}` : `${m.kind}:${'at' in m ? m.at : ''}:${'text' in m ? m.text : m.kind === 'tool' ? m.label : ''}`;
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
  view: TasksView | null;
  /** The foreground run with its plan (live or saved); its inline task shows the steps from it. */
  frontRun?: ActiveRun | null;
  roleName: string;
  /** Requests of this conversation as listed, also handled ones (kind, job, preview). */
  requests?: Question[];
  /** Active character id and the names of all; a reply by another character is signed with its name. */
  roleId?: string | null;
  names?: Record<string, string>;
  /** Her head picture (the active character's); other speakers and a missing picture show the name's first character. */
  headUrl?: string;
  now: number;
  answered: Record<string, string>;
  /** Questions cancelled here, by id. */
  cancelled: Record<string, boolean>;
  stopped: Record<string, number>;
  /** Foreground task of this conversation. */
  frontTitle: string | null;
  /** Per reply turn_id: the facts it used and the facts it added. */
  memsOf: (turnId: string | undefined) => { mems: TiMem[]; learned: TiMem[] };
  /** Why a stored failed turn failed, when agentd's error log still has it. */
  failureOf?: (turnId: string) => TextMessageProps['failure'];
  /** The task whose drawer is open. */
  openTaskId?: string | null;
  /** 引用回复 on the user's line or her reply; absent offers none. */
  onQuote?: (text: string, from: QuoteFrom) => void;
  /** The turn a link points at: its reply is marked. */
  selectedTurn?: string | null;
  onOpenDrawer: (taskId?: string) => void;
  onAnswer: (questionId: string, answers: Record<string, string[]>) => void | Promise<unknown>;
  onCancelQuestion: (questionId: string) => void;
  onQueueSide: (text: string) => void;
  /** Why 派发任务 is off, else null. */
  queueOff?: string | null;
  onReceipt?: OnDeliveryReceipt;
  /** An empty conversation offers example questions; a click puts one in the composer. Absent offers none. */
  onExample?: (text: string) => void;
}

/** The conversation stream; every entry kind of `Message` maps to one component, with a time line after a long quiet. */
export function MessageList(p: MessageListProps) {
  const { t } = useTranslation(['chat', 'common']);
  const { messages, view, frontRun = null, roleName, requests = [], roleId, names = {}, headUrl, now, onQuote, onOpenTrace } = p;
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
  // Who speaks each entry; tool rows, task and question cards do not break a speaker's run, a time line does.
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
            onFront={p.onOpenDrawer}
            onQueue={() => p.onQueueSide(m.text)}
            queueOff={p.queueOff}
            {...menu}
          />
        );
      case 'tool':
        return <ToolRow label={m.label} ms={m.ms} summary={m.summary} code={m.code} sessionAllowed={m.sessionAllowed} maxMs={toolMax} />;
      case 'task': {
        const t = view?.tasks.find((x) => x.id === m.task_id);
        if (!t || !view) return null;
        const listed = view.activeRuns[t.id] ?? null;
        const delivery = [...view.deliveries.filter((d) => d.task_id === t.id)].sort((a, b) => b.version - a.version)[0] ?? null;
        return (
          <TaskCard
            task={t}
            effective={view.effective[t.id] ?? 'running'}
            activeRun={listed && frontRun?.run_id === listed.run_id ? frontRun : listed}
            pending={view.pending.filter((x) => x.task_id === t.id)}
            stoppedAt={p.stopped[t.id] ?? null}
            delivery={delivery}
            now={now}
            selected={p.openTaskId === t.id}
            onOpenTask={() => p.onOpenDrawer(t.id)}
            onReceipt={p.onReceipt}
          />
        );
      }
      case 'question': {
        const q = view?.pending.find((x) => x.id === m.question_id);
        return (
          <QuestionCard
            at={m.at}
            question={q && q.kind === 'question' ? q : null}
            request={requests.find((r) => r.id === m.question_id)}
            roleName={roleName}
            now={now}
            answered={p.answered[m.question_id] ?? null}
            cancelled={p.cancelled[m.question_id] ?? false}
            onAnswer={(a) => p.onAnswer(m.question_id, a)}
            onCancel={() => p.onCancelQuestion(m.question_id)}
          />
        );
      }
    }
  };
  const keys = keysOf(messages);
  return (
    <>
      {messages.map((m, i) => (
        <Fragment key={keys[i]}>
          {gap[i] != null && <p className={ms.day}>{timeLine(gap[i], now)}</p>}
          {row(m, i)}
        </Fragment>
      ))}
    </>
  );
}
