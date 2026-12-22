import { Fragment, memo, useCallback, useMemo, useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { Message, Question } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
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
export function timeLine(at: number, nowDay: string) {
  const d = new Date(at);
  if (d.toDateString() === nowDay) return i18next.t('chat:stream.todayAt', { time: formatClock(at) });
  return `${d.toLocaleDateString(intlLocale(), { month: 'short', day: '2-digit' })} ${formatClock(at)}`;
}

function sameTiMems(a: readonly TiMem[], b: readonly TiMem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.id !== b[i]!.id || a[i]!.text !== b[i]!.text) return false;
  }
  return true;
}

function sameShallowRecord(a: object, b: object): boolean {
  if (a === b) return true;
  const ka = Object.keys(a) as Array<keyof typeof a>;
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

function sameFailure(a: TextMessageProps['failure'], b: TextMessageProps['failure']): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.reason !== b.reason || a.detail !== b.detail || !a.retry !== !b.retry) return false;
  if (a.next === b.next) return true;
  if (!a.next || !b.next) return false;
  return a.next.label === b.next.label && sameShallowRecord(a.next.to, b.next.to);
}

const TimeLine = memo(function TimeLine({ at, nowDay }: { at: number; nowDay: string; lang: string }) {
  return <TimeMark>{timeLine(at, nowDay)}</TimeMark>;
});

interface MeRowProps {
  at: number;
  text: string;
  roleName: string;
  first: boolean;
  onOpenTrace?: (turnId: string) => void;
  onQuote?: (text: string, from: QuoteFrom) => void;
}

const MeRow = memo(function MeRow({ at, text, roleName, first, onOpenTrace, onQuote }: MeRowProps) {
  const quote = useMemo(() => (onQuote ? (t: string) => onQuote(t, { kind: 'me', at }) : undefined), [onQuote, at]);
  return (
    <TextMessage
      mine
      at={at}
      text={text}
      roleName={roleName}
      first={first}
      {...(onOpenTrace ? { onOpenTrace } : {})}
      {...(quote ? { onQuote: quote } : {})}
    />
  );
});

interface AiRowProps {
  at: number;
  text: string;
  roleName: string;
  headUrl?: string | undefined;
  first: boolean;
  latest: boolean;
  state?: string | undefined;
  failure: TextMessageProps['failure'];
  source?: string | undefined;
  mems: TiMem[];
  learned: TiMem[];
  guideActions?: TextMessageProps['guideActions'];
  turnId?: string | undefined;
  selected: boolean;
  onOpenTrace?: (turnId: string) => void;
  onQuote?: (text: string, from: QuoteFrom) => void;
}

function sameAiRowProps(a: AiRowProps, b: AiRowProps): boolean {
  return (
    a.at === b.at &&
    a.text === b.text &&
    a.roleName === b.roleName &&
    a.headUrl === b.headUrl &&
    a.first === b.first &&
    a.latest === b.latest &&
    a.state === b.state &&
    a.source === b.source &&
    a.turnId === b.turnId &&
    a.selected === b.selected &&
    a.onOpenTrace === b.onOpenTrace &&
    a.onQuote === b.onQuote &&
    sameFailure(a.failure, b.failure) &&
    sameTiMems(a.mems, b.mems) &&
    sameTiMems(a.learned, b.learned) &&
    a.guideActions === b.guideActions
  );
}

const AiRow = memo(function AiRow({ at, text, roleName, headUrl, first, latest, state, failure, source, mems, learned, guideActions, turnId, selected, onOpenTrace, onQuote }: AiRowProps) {
  const quote = useMemo(
    () => (onQuote ? (t: string) => onQuote(t, { kind: 'ai', at, ...(turnId ? { turn_id: turnId } : {}) }) : undefined),
    [onQuote, at, turnId],
  );
  return (
    <TextMessage
      mine={false}
      at={at}
      text={text}
      roleName={roleName}
      headUrl={headUrl}
      first={first}
      latest={latest}
      state={state}
      failure={failure}
      source={source}
      mems={mems}
      learned={learned}
      guideActions={guideActions}
      turnId={turnId}
      selected={selected}
      {...(onOpenTrace ? { onOpenTrace } : {})}
      {...(quote ? { onQuote: quote } : {})}
    />
  );
}, sameAiRowProps);

interface SideRowProps {
  at: number;
  text: string;
  streaming: boolean;
  roleName: string;
  headUrl?: string | undefined;
  first: boolean;
  frontTitle: string | null;
  queueOff?: string | null;
  onFront: () => void;
  onQueueSide: (text: string) => void;
  onOpenTrace?: (turnId: string) => void;
}

const SideRow = memo(function SideRow({ at, text, streaming, roleName, headUrl, first, frontTitle, queueOff, onFront, onQueueSide, onOpenTrace }: SideRowProps) {
  const onQueue = useCallback(() => onQueueSide(text), [onQueueSide, text]);
  return (
    <SideMessage
      at={at}
      text={text}
      streaming={streaming}
      roleName={roleName}
      headUrl={headUrl}
      first={first}
      frontTitle={frontTitle}
      onFront={onFront}
      onQueue={onQueue}
      queueOff={queueOff}
      {...(onOpenTrace ? { onOpenTrace } : {})}
    />
  );
});

const ToolItemRow = memo(ToolRow);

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

/** ↑ / ↓ in the message area, which is one Tab stop: from the area to its last line or first, from a line to the one before or after it. */
export function walkLines(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  const lines = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-bub][tabindex]')];
  const at = lines.indexOf(e.target as HTMLElement);
  // A key in a line's menu or on one of its buttons is theirs.
  if (at < 0 && e.target !== e.currentTarget) return;
  const up = e.key === 'ArrowUp';
  const next = at < 0 ? (up ? lines.at(-1) : lines[0]) : lines[at + (up ? -1 : 1)];
  if (!next) return;
  e.preventDefault();
  next.focus();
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
  const { t, i18n } = useTranslation(['chat', 'common']);
  const { messages, roleName, requests = [], roleId, names = {}, headUrl, now, onQuote, onOpenTrace, onFront, onQueueSide } = p;

  const handlersRef = useRef({ onQuote, onOpenTrace, onFront, onQueueSide });
  handlersRef.current = { onQuote, onOpenTrace, onFront, onQueueSide };

  const dispatchQuote = useCallback((text: string, from: QuoteFrom) => handlersRef.current.onQuote?.(text, from), []);
  const dispatchOpenTrace = useCallback((turnId: string) => handlersRef.current.onOpenTrace?.(turnId), []);
  const dispatchFront = useCallback(() => handlersRef.current.onFront(), []);
  const dispatchQueueSide = useCallback((text: string) => handlersRef.current.onQueueSide(text), []);

  const requestById = useMemo(() => {
    if (requests.length === 0) return null;
    const map = new Map<string, Question>();
    for (const r of requests) map.set(r.id, r);
    return map;
  }, [requests]);

  if (messages.length === 0 && p.onExample) return <Examples onPick={p.onExample} />;

  const stableQuote = onQuote ? dispatchQuote : undefined;
  const stableOpenTrace = onOpenTrace ? dispatchOpenTrace : undefined;
  const nowDay = new Date(now).toDateString();

  let lastReply = -1;
  let toolMax = 1;
  let prevAt: number | null = null;
  let lastSpeaker: string | null = null;
  let firstAsk: string | undefined;
  const gap: Array<number | null> = new Array(messages.length);
  const first: boolean[] = new Array(messages.length);

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.kind === 'ai' || m.kind === 'side') lastReply = i;
    if (m.kind === 'tool' && m.ms > toolMax) toolMax = m.ms;
    if (firstAsk === undefined && m.kind === 'question') firstAsk = m.question_id;

    if (!('at' in m) || m.at == null) {
      gap[i] = null;
    } else {
      const show = prevAt != null && m.at - prevAt >= GAP_MS;
      prevAt = m.at;
      gap[i] = show ? m.at : null;
    }

    // A head on the first line of each speaker's run only. Tool rows and the requests line do not break a run; another
    // speaker, another character's reply and a time line do.
    if (gap[i] != null) lastSpeaker = null;
    const s = m.kind === 'me' ? 'me' : m.kind === 'ai' ? `ai:${m.character_id ?? roleId ?? ''}` : m.kind === 'side' ? `ai:${roleId ?? ''}` : null;
    if (s == null) {
      first[i] = false;
    } else {
      first[i] = s !== lastSpeaker;
      lastSpeaker = s;
    }
  }
  const row = (m: Message, i: number) => {
    switch (m.kind) {
      case 'me':
        return (
          <MeRow
            at={m.at}
            text={m.text}
            roleName={roleName}
            first={first[i]!}
            onOpenTrace={stableOpenTrace}
            onQuote={stableQuote}
          />
        );
      case 'ai': {
        const other = m.character_id != null && roleId != null && m.character_id !== roleId;
        const { mems, learned } = p.memsOf(m.turn_id);
        return (
          <AiRow
            at={m.at}
            text={m.text}
            roleName={other ? (names[m.character_id!] ?? t('common:nav.operator')) : roleName}
            headUrl={other ? undefined : headUrl}
            first={first[i]!}
            latest={i === lastReply}
            state={m.state}
            failure={m.state === 'failed' && m.turn_id ? p.failureOf?.(m.turn_id) : null}
            source={m.source}
            mems={mems}
            learned={learned}
            guideActions={m.guide_actions as TextMessageProps['guideActions']}
            turnId={m.turn_id}
            selected={m.turn_id != null && m.turn_id === p.selectedTurn}
            onOpenTrace={stableOpenTrace}
            onQuote={stableQuote}
          />
        );
      }
      case 'side':
        return (
          <SideRow
            at={m.at}
            text={m.text}
            streaming={Boolean(m.streaming && i === lastReply)}
            roleName={roleName}
            headUrl={headUrl}
            first={first[i]!}
            frontTitle={p.frontTitle}
            queueOff={p.queueOff}
            onFront={dispatchFront}
            onQueueSide={dispatchQueueSide}
            onOpenTrace={stableOpenTrace}
          />
        );
      case 'tool':
        return <ToolItemRow label={m.label} ms={m.ms} summary={m.summary} code={m.code} sessionAllowed={m.sessionAllowed} maxMs={toolMax} />;
      case 'question': {
        // The first waiting request carries the line for all of them.
        const r = requestById?.get(m.question_id);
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
          {gap[i] != null && <TimeLine at={gap[i]} nowDay={nowDay} lang={i18n.language} />}
          {row(m, i)}
        </Fragment>
      ))}
    </>
  );
}
