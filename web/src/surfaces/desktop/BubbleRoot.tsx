import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { getBridge, type DesktopAnchor, type DesktopState, type DockReason, type SayReplyTo, type UnreadItem } from '../../bridge';
import { formatClock } from '../../domain';
import { useSystemTheme } from '../../shell/useSystemTheme';
import { navRoute, type NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import { Btn } from '../../ui/Btn';
import { AvatarLoadingStackCard } from '../stack/cards/AvatarLoadingStackCard';
import { VoiceHintStackCard } from '../stack/cards/VoiceHintStackCard';
import { stackQuery } from '../stack/stackQuery';
import { useHover } from '../stack/useHover';
import { useSeenReceipt } from '../stack/useSeenReceipt';
import { useStackActions } from '../stack/useStackActions';
import { Acts, type ActsProps, CloseAct, StopAct, type Vote } from './bubble/Acts';
import { BubbleInput } from './bubble/BubbleInput';
import { ConfirmCard } from './bubble/ConfirmCard';
import { bubbleCards, bubbleLine, bubblePresence } from './bubble/demo';
import { HeadBubble, type BubbleKind } from './bubble/HeadBubble';
import { Reminder } from './bubble/Reminder';
import { Speech } from './bubble/Speech';
import { Thought } from './bubble/Thought';
import { useBubbleCards } from './bubble/useBubbleCards';
import { useCollapse, type CollapseTarget } from './bubble/useCollapse';
import { useQuickInput } from './bubble/useQuickInput';
import { useSpeech } from './bubble/useSpeech';
import { asksFeedback, ERROR_MS, failOf, lingerMs, type Bar } from './comm/commReducer';
import { Subtitle } from './comm/Subtitle';
import { useAnchor } from './hooks/useAnchor';
import { useContentSize } from './hooks/useContentSize';
import { useDesktopState } from './hooks/useDesktopState';
import { useMountedLog } from './hooks/useMountedLog';
import { usePresence } from './hooks/usePresence';
import { useRegions } from './hooks/useRegions';
import { fakeDemo, readPresence } from './tags/presence';
import bubble from './bubble/Bubble.module.css';
import styles from './BubbleRoot.module.css';

/** Docked for these, she is not on screen to point at: her line shows as a subtitle under the menu bar. */
const SUBTITLE: DockReason[] = ['hidden', 'fullscreen', 'offscreen', 'stale'];
/** How long native's `notice` line and a 屏幕识读 receipt stay. */
const NOTICE_MS = 4000;
/** How long the last card stays, then fades (`.leaving`), once there is nothing left to say. */
const LEAVE_MS = 500;
const NO_PLAYBACK: NonNullable<DesktopState['playback']> = {};
/** The ids of the thoughts already shown, newest last: the page is made anew each time native wakes the bubble. */
const SHOWN_THOUGHTS = 'ef.bubble.shownThoughts';
const KEEP_THOUGHTS = 32;

/** The card's standard width, and its side padding: a final text that fits one row of 288 px gets its own width, 120 at least. */
const CARD_W = 320;
const CARD_PAD_X = 16;
const CARD_MIN_W = 120;
/** With a time in the kind row, its word and time need this much. */
const CARD_MIN_W_TIMED = 160;
const BODY_FONT = '15px "HarmonyOS Sans SC", "PingFang SC", system-ui, sans-serif';
/** `.root`'s padding: the tail's room, and the drag strip over the card. */
const PAD_X = 16;
const PAD_TOP = 22;
const PAD_BOTTOM = 16;
/** The tallest card per mode: the text card is padding 13 + kind row 22 + five 24 px lines + one action row 32 + padding 15;
 *  the approval holds a four-line command, a wrapped title and a note; 快速输入 a five-line text over the box and its error. */
const CARD_MAX_H = { text: 202, confirm: 300, input: 360 };
type Mode = keyof typeof CARD_MAX_H;
/** The hover actions' room under the text card. */
const ACTS_H = 40;
const PANEL_W = CARD_W + 2 * PAD_X;

function shownThoughts(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(SHOWN_THOUGHTS) ?? '[]');
    return Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function keepShownThought(id: string): void {
  localStorage.setItem(SHOWN_THOUGHTS, JSON.stringify([...shownThoughts().filter((x) => x !== id), id].slice(-KEEP_THOUGHTS)));
}

/** The text of native's last `notice` command, for `NOTICE_MS`; `expandStack` unfolds a folded approval; `again` is what the
 *  status chip's 未读 opened, until it goes. */
function useCommands(): { notice: { n: number; text: string } | null; unfold: number; again: UnreadItem | null; setAgain: (item: UnreadItem | null) => void } {
  const [notice, setNotice] = useState<{ n: number; text: string } | null>(null);
  const [unfold, setUnfold] = useState(0);
  const [again, setAgain] = useState<UnreadItem | null>(null);
  const sent = useRef(0);
  useEffect(
    () =>
      getBridge().desktop.onCommand((c) => {
        if (c.kind === 'notice') setNotice({ n: (sent.current += 1), text: c.text });
        else if (c.kind === 'expandStack') setUnfold((n) => n + 1);
        else if (c.kind === 'reopen') setAgain(c.item);
      }),
    [],
  );
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);
  return { notice, unfold, again, setAgain };
}

/** The card edge the tail leaves from, toward her: the edge facing her side of the panel, else the side her head is on. */
function tailOf(a: DesktopAnchor | null): 'left' | 'right' | 'top' | 'bottom' | null {
  const to = a?.toHead;
  if (!a || !to || (to.dx === 0 && to.dy === 0)) return null;
  if (a.side === 'left' || a.side === 'right') return a.side === 'left' ? 'right' : 'left';
  if (a.side === 'above' || a.side === 'below') return a.side === 'above' ? 'bottom' : 'top';
  if (Math.abs(to.dx) >= 40) return to.dx > 0 ? 'right' : 'left';
  return to.dy > 0 ? 'bottom' : 'top';
}

/**
 * `stack.html#/bubble`, the bubble beside her head, only while there is something to say: an approval on the white paper
 * card, else a due reminder, native's push-to-talk hint or a failed avatar, a failed task or a failed line, a result, a
 * receipt, her line, or a new thought, each once. One shape for them all; it goes after its time (an approval stays), and
 * 快速输入 opens in it. Native sizes and places the panel.
 */
export function BubbleRoot() {
  const [q] = useState(stackQuery);
  const still = q.get('still') === '1';
  useSystemTheme(q.get('theme'));
  useEffect(() => {
    document.documentElement.classList.toggle('still', still);
  }, [still]);

  const anchor = useAnchor();
  const state = useDesktopState();
  const plugins = usePlugins();
  const [demo] = useState(fakeDemo);
  const [demoCards] = useState(() => bubbleCards(demo));
  const [demoLine] = useState(() => bubbleLine(demo));
  const pushed = usePresence();
  const presence = useMemo(() => bubblePresence(pushed, demo), [pushed, demo]);
  const view = useMemo(() => readPresence(presence), [presence]);
  const cards = useBubbleCards(demoCards);
  const input = useQuickInput();
  const { notice, unfold, again, setAgain } = useCommands();
  // Feedback stays attached to the originating line as the bubble content changes.
  const [voted, setVoted] = useState<{ id: string; value: Vote } | null>(null);
  // The id of her own line or thought the user hovered, answered or voted on while it showed: it does not go unread.
  const seen = useRef<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const { ref: hoverRef, hovered, handlers } = useHover<HTMLDivElement>();
  const hint = cards.voice ?? (cards.loading?.phase === 'failed' ? cards.loading : null);
  // agentd's `speak` already leaves out a character without a voice profile and 静音.
  const voiceOn = state?.tts !== 'off' && state?.tts !== 'unreachable';
  const { bar, side, dispatch, preparing, heldForVoice } = useSpeech(demoLine, still, hovered, state?.playback ?? NO_PLAYBACK, voiceOn);
  const all = cards.all;
  // A decision that did not go out (a declined native confirm, busy, offline) shows on the approval card for NOTICE_MS.
  const [decideNote, setDecideNote] = useState<{ text: string } | null>(null);
  useEffect(() => {
    if (!decideNote) return;
    const t = setTimeout(() => setDecideNote(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [decideNote]);
  const { act } = useStackActions({ toast: (t) => setDecideNote(t && { text: t.text }) }, (id) => all.find((c) => c.id === id));

  // 去处理 from the status mark unfolds the approval ✕ put away, until the next one is folded.
  const [unfolded, setUnfolded] = useState(0);
  useEffect(() => {
    if (unfold > 0) setUnfolded(unfold);
  }, [unfold]);
  const confirm = cards.approvals[0] ?? (unfolded > 0 ? (cards.folded[0] ?? null) : null);
  const waiting = cards.approvals.length + cards.folded.length - (confirm ? 1 : 0);

  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useContentSize(rootRef);
  useMountedLog('bubble');

  const bridge = getBridge();
  const openChat = (id: string) => bridge.window.openMain(`/chat?turn=${encodeURIComponent(id)}`);
  const go = (to: NavTarget) => bridge.window.openMain(navRoute(to));
  // 停止 ends the foreground turn in agentd; ✕ only hides the line.
  const stopOf = (b: Bar) =>
    b.kind === 'main' && (b.phase === 'thinking' || b.phase === 'streaming')
      ? () => void bridge.agentd.request('POST', '/turn/cancel', { reason: 'client_cancel', line_id: b.id })
      : null;
  const feedback = (id: string, value: Vote | 'dismissed') => bridge.agentd.request('POST', '/feedback', { line_id: id, value });
  const voteOn = (id: string): ActsProps['vote'] => ({
    sent: voted?.id === id ? voted.value : null,
    send: (value) => {
      seen.current = id;
      setFeedbackError(null);
      void feedback(id, value).then((res) => {
        if (res.status === 200) setVoted({ id, value });
        else setFeedbackError(id);
      }, () => setFeedbackError(id));
    },
  });
  const docked = anchor?.docked && SUBTITLE.includes(anchor.docked) ? anchor.docked : null;
  const due = cards.reminder;
  // A `reminder_due` announce card may merge several commitments.
  const dueIds = due?.commitment_ids ?? (due?.commitment_id ? [due.commitment_id] : []);

  // A thought pops up once: a thought already shown, here or on an earlier page, or put away, does not come back.
  const [goneThoughts, setGoneThoughts] = useState<ReadonlySet<string>>(() => new Set(shownThoughts()));
  const thought = view.thought && !goneThoughts.has(view.thought.id) ? view.thought : null;

  let kind: BubbleKind = 'speech';
  let main: ReactNode = null;
  let text = '';
  let time: string | undefined;
  let one: ReactNode = null;
  let stop: (() => void) | null = null;
  let away: CollapseTarget | null = null;
  let replyTo: SayReplyTo | undefined;
  let onClose: (() => void) | null = null;
  let vote: ActsProps['vote'] = null;
  /** Her own line or a thought: unread once its timer puts it away unseen. */
  let own: UnreadItem | null = null;
  /** Her line from the reducer is what the bubble shows. */
  let line = false;
  /** A stack card the bubble shows: once put away it moves to native's history. */
  let card: string | null = null;
  /** The card keeps the standard width whatever its text: it has a row of buttons, a stack card, or text still coming. */
  let wide = false;
  if (again) {
    main = again.kind === 'thought'
      ? <Thought thought={{ id: again.id, text: again.text, offer: null, reply: null }} composing={input.open != null} />
      : <Speech bar={{ id: again.id, kind: 'main', text: again.text, phase: 'linger', reason: null, error: null, pinned: false, held: false, left: 0, total: 0, seq: 0 }}
          name="" onOpen={() => openChat(again.id)} />;
    text = again.text;
    replyTo = { kind: again.kind, id: again.id };
    onClose = () => setAgain(null);
    away = { key: `again:${again.kind}:${again.id}`, text: again.text, ms: lingerMs(again.text) };
  } else if (due) {
    kind = 'remind';
    main = <Reminder card={due} />;
    text = due.title;
    time = formatClock(due.at);
    card = due.id;
    away = { key: `card:${due.id}`, text, ms: lingerMs(text) };
  } else if (cards.usage) {
    const u = cards.usage;
    kind = 'remind';
    main = <p className={bubble.text}>{u.title}</p>;
    text = u.title;
    time = formatClock(u.at);
    card = u.id;
    one = <Btn variant="text" size="sm" onClick={() => go({ page: 'settings', group: 'kernel', item: 'capUsd' })}>调整上限</Btn>;
    wide = true;
    away = { key: `card:${u.id}`, text, ms: lingerMs(text) };
  } else if (hint) {
    kind = hint.variant === 'loading' ? 'error' : 'notice';
    main = hint.variant === 'voice'
      ? <VoiceHintStackCard card={hint} act={act} />
      : <AvatarLoadingStackCard card={hint} act={act} />;
    text = hint.title;
    wide = true;
  } else if (cards.failed) {
    const f = cards.failed;
    kind = 'error';
    main = <p className={bubble.text}>{f.title}：{f.reason}</p>;
    text = `${f.title}：${f.reason}`;
    card = f.id;
    one = <Btn variant="text" size="sm" onClick={() => bridge.window.openMain(navRoute({ page: 'tasks', sel: f.task_id }))}>看详情</Btn>;
    wide = true;
    away = { key: `card:${f.id}`, text, ms: ERROR_MS };
  } else if (bar?.phase === 'error') {
    const { reason, next } = failOf(bar);
    kind = 'error';
    main = <p className={bubble.text}>{reason}</p>;
    text = bar.text;
    one = (
      <span className={bubble.acts}>
        {next && <Btn variant="ghost" size="sm" onClick={() => go(next.to)}>{next.label}</Btn>}
        <Btn variant="text" size="sm" onClick={() => openChat(bar.id)}>查看详情</Btn>
      </span>
    );
    onClose = () => dispatch({ type: 'close', id: bar.id });
    line = true;
    wide = true;
  } else if (cards.done) {
    const d = cards.done;
    kind = 'done';
    main = <p className={bubble.text}>{d.title}</p>;
    text = d.title;
    time = '刚刚';
    card = d.id;
    one = <Btn variant="text" size="sm" onClick={() => bridge.window.openMain(navRoute(d.task_id ? { page: 'tasks', sel: d.task_id } : { page: 'tasks' }))}>打开</Btn>;
    wide = true;
    away = { key: `card:${d.id}`, text, ms: lingerMs(text) };
  } else if (cards.look) {
    kind = 'notice';
    main = <p className={bubble.text} role="status" aria-label={cards.look.title}>{cards.look.title}</p>;
    text = cards.look.title;
    card = cards.look.id;
    away = { key: `card:${cards.look.id}`, text, ms: NOTICE_MS };
  } else if (bar?.phase === 'thinking') {
    main = <Speech bar={bar} name="" onOpen={() => openChat(bar.id)} />;
    stop = stopOf(bar);
    line = true;
    wide = true;
  } else if (bar) {
    main = (
      <>
        <Speech bar={bar} name="" onOpen={() => openChat(bar.id)} />
        {preparing && <p className={bubble.note} role="status">语音准备中</p>}
      </>
    );
    stop = stopOf(bar);
    line = true;
    wide = bar.phase !== 'linger';
    text = bar.text;
    replyTo = { kind: 'line', id: bar.id };
    if (asksFeedback(bar.reason)) vote = voteOn(bar.id);
    onClose = () => {
      if (asksFeedback(bar.reason)) void feedback(bar.id, 'dismissed');
      dispatch({ type: 'close', id: bar.id });
    };
    if (bar.phase === 'linger') away = { key: `line:${bar.id}`, text: bar.text, ms: lingerMs(bar.text) };
    if (bar.phase === 'linger' && asksFeedback(bar.reason)) own = { kind: 'line', id: bar.id, text: bar.text };
  } else if (!bar && thought) {
    main = <Thought thought={thought} composing={input.open != null} />;
    text = thought.text;
    replyTo = { kind: 'thought', id: thought.id };
    vote = voteOn(thought.id);
    onClose = () => {
      void feedback(thought.id, 'dismissed');
      setGoneThoughts((s) => new Set(s).add(thought.id));
    };
    away = { key: `thought:${thought.id}`, text: thought.text, ms: lingerMs(thought.text) };
    own = { kind: 'thought', id: thought.id, text: thought.text };
    wide = Boolean(thought.offer && thought.reply);
  }
  // A side session's answer shows under her line.
  if (line && side) {
    wide = true;
    main = (
      <div className={bubble.main}>
        {main}
        <Speech bar={side} name="" onOpen={() => openChat(side.id)} go={go} />
      </div>
    );
  }

  // Docked, only her line shows (in the subtitle bar), so only it runs out.
  const { collapsed, timer } = useCollapse(confirm || (docked && !line) ? null : away, still, hovered || input.open != null);
  // What went away stays away: a thought by its id, her line out of the reducer, a stack card in native's history.
  const awayKey = away?.key ?? null;
  // Her voiced line goes at its words' time or once her voice is done, whichever is later.
  const gone = collapsed && !(heldForVoice && awayKey === `line:${bar?.id}`);
  useEffect(() => {
    if (!gone || awayKey == null) return;
    if (awayKey.startsWith('line:')) dispatch({ type: 'close', id: awayKey.slice('line:'.length) });
    if (awayKey.startsWith('again:')) setAgain(null);
    if (own && !docked && seen.current !== own.id) getBridge().desktop.unread(own);
    if (card && !demoCards) void getBridge().stack.collapse(card).catch(() => {});
  }, [gone, awayKey, card, demoCards, dispatch, setAgain]);

  const said = main != null && !gone;
  const ownId = own?.id ?? null;
  useEffect(() => {
    if (said && ownId != null && (hovered || input.open != null)) seen.current = ownId;
  }, [said, ownId, hovered, input.open]);
  // The reminder is seen only where a body below draws `main`: in the input, or when no approval covers it and she is on screen.
  useSeenReceipt(dueIds, !demoCards && due != null && said && (input.open != null || (!confirm && !docked)));
  // A thought shown once, then replaced or put away, does not come back.
  const showingThought = said && !docked && !confirm && awayKey?.startsWith('thought:') ? awayKey.slice('thought:'.length) : null;
  const lastThought = useRef<string | null>(null);
  useEffect(() => {
    const was = lastThought.current;
    lastThought.current = showingThought;
    if (showingThought != null) keepShownThought(showingThought);
    if (was != null && was !== showingThought) setGoneThoughts((g) => new Set(g).add(was));
  }, [showingThought]);
  const extra = notice != null || cards.dropError != null || input.error != null || (replyTo?.id != null && feedbackError === replyTo.id);
  const tail = docked ? null : tailOf(anchor);
  const acts = replyTo || onClose ? (
    <Acts key={replyTo?.id ?? 'idle'} replyLabel="回复" onReply={() => input.reply(text, replyTo)} vote={vote} onStop={stop} />
  ) : stop ? <StopAct onStop={stop} /> : null;
  const close = onClose && <CloseAct onClose={onClose} />;
  // Her line keeps one key from thinking to its end, so the card stays as it grows.
  const textKey = away?.key ?? (hint ? `card:${hint.id}` : line && bar ? `line:${bar.id}` : 'none');
  // The width is taken once per text: a final text on one row of 288 px gets its own, anything else 320.
  const tier = useRef({ key: '', width: CARD_W });
  if (said && tier.current.key !== textKey) {
    let width = CARD_W;
    const ctx = wide || text.includes('\n') ? null : document.createElement('canvas').getContext('2d');
    if (ctx) {
      ctx.font = BODY_FONT;
      // 2 px over: the page draws a run a fraction wider than canvas measures it, and a 1 px short box wraps the last word.
      const w = Math.ceil(ctx.measureText(text).width) + 2;
      if (w <= CARD_W - 2 * CARD_PAD_X) width = Math.max(time ? CARD_MIN_W_TIMED : CARD_MIN_W, w + 2 * CARD_PAD_X);
    }
    tier.current = { key: textKey, width };
  }

  let body: ReactNode = null;
  let mode: Mode = 'text';
  if (input.open) {
    mode = 'input';
    body = (
      <HeadBubble kind="speech" tail={tail} textKey={textKey}>
        {said && main}
        {input.error && <p className={bubble.err} role="alert">{input.error}</p>}
        <BubbleInput open={input.open} state={state} attachment={input.attachment} onDrop={input.drop} onClose={input.close} />
      </HeadBubble>
    );
  } else if (confirm) {
    mode = 'confirm';
    // Docked, it shows under the subtitle bar.
    body = (
      <ConfirmCard key={confirm.id} card={confirm} more={waiting} tail={tail === 'top' ? null : tail} note={decideNote?.text ?? null} act={(a) => {
        if (a.type === 'collapse') setUnfolded(0);
        act(a);
      }} onDetails={() => bridge.window.openMain(navRoute(resolveWorkRoute(plugins, { kind: 'item', id: confirm.id })))} />
    );
  } else if (!docked && (said || extra)) {
    body = (
      <HeadBubble
        kind={said ? kind : 'notice'}
        time={said ? time : undefined}
        tail={tail}
        width={said ? tier.current.width : CARD_W}
        textKey={textKey}
        acts={said ? acts : null}
        close={said ? close : null}
        one={said ? one : null}
        timer={said ? timer : null}
        speaking={said && line && bar?.utterance != null && state?.playback?.[bar.utterance] === 'playing'}
      >
        {said && main}
        {notice && (
          <p key={notice.n} className={`${bubble.note} ${bubble.fade}`} role="status">
            {notice.text}
          </p>
        )}
        {replyTo?.id != null && feedbackError === replyTo.id && <p className={bubble.err} role="status">反馈发送失败，可以重试</p>}
        {cards.dropError && <p className={bubble.err} role="alert">{cards.dropError}</p>}
        {input.error && <p className={bubble.err} role="alert">{input.error}</p>}
      </HeadBubble>
    );
  }

  // A gap between two things to say (a line closed, the next not yet in) keeps the last card instead of unmounting it.
  const last = useRef<ReactNode>(null);
  const lastMode = useRef<Mode>('text');
  const [, setLeft] = useState(0);
  if (body) {
    last.current = body;
    lastMode.current = mode;
  }
  const leaving = !body && last.current != null;
  useEffect(() => {
    if (!leaving) return;
    const t = setTimeout(() => {
      last.current = null;
      setLeft((n) => n + 1);
    }, LEAVE_MS);
    return () => clearTimeout(t);
  }, [leaving]);
  const shown = body ?? last.current;
  // A fixed size per mode, the card at its top (at its bottom above her): native resizes the panel only when the mode changes.
  const sized = shown && !(docked && bar) ? lastMode.current : null;
  const sizing = sized
    ? ({
        width: PANEL_W,
        height: PAD_TOP + CARD_MAX_H[sized] + (sized === 'text' ? ACTS_H : 0) + PAD_BOTTOM,
        '--card-max': `${CARD_MAX_H[sized]}px`,
      } as CSSProperties)
    : undefined;

  return (
    <div ref={rootRef} className={styles.root} style={sizing} data-mode={sized ?? undefined} data-surface-root="bubble" data-side={anchor?.side} data-docked={anchor?.docked ?? undefined}>
      {docked && bar && (
        <div className={styles.sub} data-glass="">
          <Subtitle bar={bar} name={state?.character?.name ?? ''} onOpen={() => openChat(bar.id)} go={go} onStop={stopOf(bar)} />
          {side && <Subtitle bar={side} name="" onOpen={() => openChat(side.id)} go={go} />}
        </div>
      )}
      {shown && (
        <div ref={hoverRef} {...handlers} className={leaving ? styles.leaving : undefined} inert={leaving} aria-hidden={leaving || undefined}>
          {shown}
        </div>
      )}
    </div>
  );
}
