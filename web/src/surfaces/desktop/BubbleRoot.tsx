import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopAnchor, type DesktopState, type DockReason, type SayReplyTo, type UnreadItem } from '../../bridge';
import { formatClock } from '../../domain';
import { formatAgo } from '../../domain/time';
import { useSystemTheme } from '../../shell/useSystemTheme';
import { navRoute, type NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import { Btn } from '../../ui/Btn';
import type { IconName } from '../../ui/Icon';
import { AvatarLoadingStackCard } from '../stack/cards/AvatarLoadingStackCard';
import { VoiceHintStackCard } from '../stack/cards/VoiceHintStackCard';
import { stackQuery } from '../stack/stackQuery';
import { useHover } from '../stack/useHover';
import { useSeenReceipt } from '../stack/useSeenReceipt';
import { useStackActions } from '../stack/useStackActions';
import { Acts, type ActsProps, CloseAct, StopAct, type Vote } from './bubble/Acts';
import { BubbleInput } from './bubble/BubbleInput';
import { CommWindow } from './bubble/CommWindow';
import { ConfirmCard } from './bubble/ConfirmCard';
import { DropCard } from './bubble/DropCard';
import { bubbleCards, bubbleLine, bubblePresence, commLog } from './bubble/demo';
import { HeadBubble, type BubbleKind } from './bubble/HeadBubble';
import { NoticeStrip, type NoticeTone } from './bubble/NoticeStrip';
import { Reminder } from './bubble/Reminder';
import { Speech } from './bubble/Speech';
import { Thought } from './bubble/Thought';
import { useBubbleCards } from './bubble/useBubbleCards';
import { useCollapse, type CollapseTarget } from './bubble/useCollapse';
import { usePast, type PastRow } from './bubble/usePast';
import { saidBar, useQuickInput } from './bubble/useQuickInput';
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
/** How long a result's strip stays. */
const DONE_MS = 4000;
/** How long the last card stays, then fades (`.leaving`), once there is nothing left to say. */
const LEAVE_MS = 500;
const NO_PLAYBACK: NonNullable<DesktopState['playback']> = {};
/** The ids of the thoughts already shown, newest last: the page is made anew each time native wakes the bubble. */
const SHOWN_THOUGHTS = 'ef.bubble.shownThoughts';
const KEEP_THOUGHTS = 32;
/** 气泡透明度 without a setting. */
const BUBBLE_ALPHA = 0.9;

/** The card's standard width, and its side padding: a final text that fits one row of 288 px gets its own width, 120 at least. */
const CARD_W = 320;
const CARD_PAD_X = 16;
const CARD_MIN_W = 120;
/** With a time in the kind row, its word and time need this much. */
const CARD_MIN_W_TIMED = 160;
const BODY_FONT = '15px "HarmonyOS Sans SC", "PingFang SC", system-ui, sans-serif';
/** `.root`'s padding: room for the tail, ✕ on the card's corner (6 px out) and a notice strip's (11 px out). */
const PAD_X = 16;
const PAD_TOP = 22;
const PAD_BOTTOM = 16;
/** The tallest card per mode: the text card is padding 13 + kind row 22 + five 24 px lines + one action row 32 + padding 15;
 *  the stack is that card under two of her earlier lines (Bubble.module.css `.past`, 65 a row); the approval holds a four-line
 *  command, a wrapped title and a note; the 通讯窗 is as tall as it is wide. */
const CARD_MAX_H = { text: 202, stack: 332, confirm: 300, comm: 420 };
type Mode = keyof typeof CARD_MAX_H;
/** The hover actions' room under the text card, or over it while the tail is at its bottom; ✕ reaches 6 px into it. */
const ACTS_H = 40;
const PANEL_W = CARD_W + 2 * PAD_X;
/** The 通讯窗's width; its panel has PAD_X all round. */
const COMM_W = 420;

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
 * card, else her line or a new thought in the bubble, or a system event (a due reminder, a failure, a result, usage, a
 * voice hint) in the notice strip, one at a time by rank; each goes after its time (an approval stays). 快速输入 opens as
 * the 通讯窗, which takes her lines while open and keeps everything else back until it closes. Native sizes and places the panel.
 */
export function BubbleRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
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
  const [demoLog] = useState(() => commLog(demo));
  const pushed = usePresence();
  const presence = useMemo(() => bubblePresence(pushed, demo), [pushed, demo]);
  const view = useMemo(() => readPresence(presence), [presence]);
  const cards = useBubbleCards(demoCards, plugins.personal_agent);
  const input = useQuickInput(demoLog);
  const { notice, unfold, again, setAgain } = useCommands();
  // Feedback stays attached to the originating line as the bubble content changes.
  const [voted, setVoted] = useState<{ id: string; value: Vote } | null>(null);
  // The id of her own line or thought the user hovered, answered or voted on while it showed: it does not go unread.
  const seen = useRef<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const { ref: hoverRef, hovered, handlers } = useHover<HTMLDivElement>();
  const subHover = useHover<HTMLDivElement>();
  // agentd's `speak` already leaves out a character without a voice profile and 静音.
  const voiceOn = state?.tts !== 'off' && state?.tts !== 'unreachable';
  const { bar, side, dispatch, preparing, heldForVoice } = useSpeech(demoLine, still, hovered || subHover.hovered, state?.playback ?? NO_PLAYBACK, voiceOn);
  const commOpen = input.open != null;
  // 对话气泡 off: her lines and thoughts draw nothing here, and her own go unread once finished.
  const quiet = state?.showBubble === false;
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

  // A 屏幕识读 receipt and the push-to-talk card while she listens draw nothing: the status column shows them.
  const lookId = cards.look?.id ?? null;
  useEffect(() => {
    if (lookId == null || demoCards) return;
    const t = setTimeout(() => void getBridge().stack.collapse(lookId).catch(() => {}), NOTICE_MS);
    return () => clearTimeout(t);
  }, [lookId, demoCards]);
  const hint = cards.voice?.phase === 'listening' ? null : cards.voice;
  const broken = cards.loading?.phase === 'failed' ? cards.loading : null;
  // Stack cards put away here: native drops them from the next push, a demo never.
  const [putAway, setPutAway] = useState<ReadonlySet<string>>(() => new Set());
  const putCard = (id: string) => {
    setPutAway((s) => new Set(s).add(`card:${id}`));
    if (!demoCards) void getBridge().stack.collapse(id).catch(() => {});
  };

  // What may show, by rank (lower first) and in order within a rank: her line being said, a due reminder, a failure, her
  // said line, a reopened unread or a thought, then a result, usage or a voice hint.
  const playing = bar?.utterance != null && state?.playback?.[bar.utterance] === 'playing';
  const barRank = bar?.phase === 'thinking' || bar?.phase === 'streaming' || playing ? 3 : bar?.phase === 'error' ? 5 : 6;
  const ranked: [string | false | null, number][] = [
    [due && `card:${due.id}`, 4],
    [cards.failed && `card:${cards.failed.id}`, 5],
    [bar && (!quiet || bar.phase === 'error') && `line:${bar.id}`, barRank],
    [broken && `card:${broken.id}`, 5],
    [again && `again:${again.kind}:${again.id}`, 6],
    [!quiet && !bar && thought && `thought:${thought.id}`, 6],
    [cards.done && `card:${cards.done.id}`, 7],
    [cards.usage && `card:${cards.usage.id}`, 7],
    [hint && `card:${hint.id}`, 7],
  ];
  const queue = ranked.filter((e): e is [string, number] => typeof e[0] === 'string' && !putAway.has(e[0])).sort((a, b) => a[1] - b[1]);
  // What shows stays until it goes, unless something ranked above it arrives (or rises above the rank it waited at).
  const showing = useRef<string | null>(null);
  const waited = useRef(new Map<string, number>());
  const held = queue.find(([k]) => k === showing.current);
  const jump = held != null && queue.some(([k, r]) => r < held[1] && r < (waited.current.get(k) ?? Infinity));
  const pick = (held && !jump ? held : queue[0])?.[0] ?? null;
  showing.current = pick;
  waited.current = new Map(queue.filter(([k]) => k !== pick));

  // Her lines and thoughts stack while she goes on: what a newer one took the place of stays above it, two rows deep.
  const drawsHers = pick != null && !commOpen && !confirm && !docked;
  const hers: PastRow[] | null = !drawsHers
    ? null
    : bar && pick === `line:${bar.id}`
      ? [bar, ...(side ? [side] : [])].map((b) => ({ id: b.id, text: b.text, of: 'line' as const }))
      : thought && pick === `thought:${thought.id}`
        ? [{ id: thought.id, text: thought.text, of: 'thought' }]
        : again && pick.startsWith('again:')
          ? [{ id: again.id, text: again.text, of: again.kind }]
          : null;
  const past = usePast(hers);
  // While the 通讯窗 is open her lines go into its log, the rows over her newest first.
  const hear = input.hear;
  useEffect(() => {
    if (!commOpen) return;
    for (const r of past.rows) hear(saidBar(r.id, r.text), r.of);
    for (const b of [bar, side]) if (b && b.phase !== 'fading') hear(b);
  }, [commOpen, past.rows, bar, side, hear]);

  let kind: BubbleKind = 'speech';
  /** A system event shows in the notice strip, with its kind's colour, icon and word. */
  let strip: { tone: NoticeTone; icon?: IconName; word: string; card?: boolean } | null = null;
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
  if (pick == null) {
    // Nothing to say.
  } else if (again && pick.startsWith('again:')) {
    const reopened = saidBar(again.id, again.text);
    main = again.kind === 'thought'
      ? <Thought thought={{ id: again.id, text: again.text, offer: null, reply: null }} composing={input.open != null} />
      : <Speech bar={reopened} name="" onOpen={() => input.expand(reopened)} />;
    text = again.text;
    replyTo = { kind: again.kind, id: again.id };
    onClose = () => setAgain(null);
    away = { key: `again:${again.kind}:${again.id}`, text: again.text, ms: lingerMs(again.text) };
  } else if (due && pick === `card:${due.id}`) {
    strip = { tone: 'remind', word: t('bubble.kind.remind') };
    main = <Reminder card={due} />;
    text = due.title;
    time = formatAgo(Date.now() - due.at);
    card = due.id;
    away = { key: pick, text, ms: lingerMs(text) };
  } else if (cards.failed && pick === `card:${cards.failed.id}`) {
    const f = cards.failed;
    strip = { tone: 'error', icon: 'warn', word: t('common:status.error') };
    main = <p className={bubble.text}>{t('bubble.failed', { title: f.title, reason: f.reason })}</p>;
    text = t('bubble.failed', { title: f.title, reason: f.reason });
    card = f.id;
    one = <Btn variant="link" size="sm" onClick={() => bridge.window.openMain(navRoute({ page: 'tasks', sel: f.task_id }))}>{t('common:actions.viewDetails')}</Btn>;
    onClose = () => putCard(f.id);
    away = { key: pick, text, ms: ERROR_MS };
  } else if (broken && pick === `card:${broken.id}`) {
    strip = { tone: 'error', icon: 'warn', word: t('common:status.error'), card: true };
    main = <AvatarLoadingStackCard card={broken} act={act} />;
    text = broken.title;
  } else if (cards.done && pick === `card:${cards.done.id}`) {
    const d = cards.done;
    strip = { tone: 'done', icon: 'check', word: t('common:status.completed') };
    main = <p className={bubble.text}>{d.title}</p>;
    text = d.title;
    time = t('bubble.justNow');
    card = d.id;
    one = <Btn variant="link" size="sm" onClick={() => bridge.window.openMain(navRoute(d.task_id ? { page: 'tasks', sel: d.task_id } : { page: 'tasks' }))}>{t('common:actions.open')}</Btn>;
    onClose = () => putCard(d.id);
    away = { key: pick, text, ms: DONE_MS };
  } else if (cards.usage && pick === `card:${cards.usage.id}`) {
    const u = cards.usage;
    strip = { tone: 'warn', icon: 'info', word: t('bubble.kind.usage') };
    main = <p className={bubble.text}>{u.title}</p>;
    text = u.title;
    time = formatClock(u.at);
    card = u.id;
    one = <Btn variant="link" size="sm" onClick={() => go({ page: 'settings', group: 'kernel', item: 'capUsd' })}>{t('bubble.adjustLimit')}</Btn>;
    onClose = () => putCard(u.id);
    away = { key: pick, text, ms: lingerMs(text) };
  } else if (hint && pick === `card:${hint.id}`) {
    strip = { tone: 'warn', icon: hint.phase === 'mic_denied' ? 'mic' : 'voice', word: t('plugins:voice'), card: true };
    main = <VoiceHintStackCard card={hint} act={act} />;
    text = hint.title;
  } else if (bar && pick === `line:${bar.id}` && bar.phase === 'error') {
    const { reason, next } = failOf(bar);
    // Under rows of hers it says why in the error colour, without the kind row over them all.
    if (!past.rows.length) kind = 'error';
    main = <p className={past.rows.length ? bubble.err : bubble.text}>{reason}</p>;
    text = bar.text;
    one = (
      <span className={bubble.acts}>
        {next && <Btn variant="ghost" size="sm" onClick={() => go(next.to)}>{next.label}</Btn>}
        <Btn variant="text" size="sm" onClick={() => openChat(bar.id)}>{t('common:actions.viewDetails')}</Btn>
      </span>
    );
    onClose = () => dispatch({ type: 'close', id: bar.id });
    line = true;
    wide = true;
  } else if (bar && pick === `line:${bar.id}` && bar.phase === 'thinking') {
    main = <Speech bar={bar} name="" onOpen={() => input.expand(bar)} />;
    stop = stopOf(bar);
    line = true;
    wide = true;
  } else if (bar && pick === `line:${bar.id}`) {
    main = (
      <>
        <Speech bar={bar} name="" onOpen={() => input.expand(bar)} />
        {preparing && <p className={bubble.note} role="status">{t('bubble.voicePreparing')}</p>}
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
  } else if (thought && pick === `thought:${thought.id}`) {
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
        <Speech bar={side} name="" onOpen={() => input.expand(side)} go={go} />
      </div>
    );
  }
  const stacked = hers != null && past.rows.length > 0;
  if (stacked) {
    wide = true;
    main = (
      <div className={bubble.stack}>
        {past.rows.map((r) => (
          <button key={r.id} type="button" className={bubble.past} data-past="" aria-label={t('bubble.expandPast', { text: r.text })} onClick={() => input.expand(saidBar(r.id, r.text))}>
            <span>{r.text}</span>
          </button>
        ))}
        {main}
      </div>
    );
    const closeNewest = onClose;
    if (closeNewest) onClose = () => {
      past.clear();
      closeNewest();
    };
  }

  // Docked, only her line shows (in the subtitle bar), so only it runs out.
  const { collapsed, timer } = useCollapse(cards.drop || confirm || (docked && !line) ? null : away, still, hovered || subHover.hovered || input.open != null);
  // What went away stays away: a thought by its id, her line out of the reducer, a stack card in native's history.
  const awayKey = away?.key ?? null;
  // Her voiced line goes at its words' time or once her voice is done, whichever is later.
  const gone = collapsed && !(heldForVoice && awayKey === `line:${bar?.id}`);
  useEffect(() => {
    if (!gone || awayKey == null) return;
    if (!awayKey.startsWith('card:')) past.clear();
    if (awayKey.startsWith('line:')) dispatch({ type: 'close', id: awayKey.slice('line:'.length) });
    if (awayKey.startsWith('again:')) setAgain(null);
    if (own && !docked && seen.current !== own.id) getBridge().desktop.unread(own);
    if (card) setPutAway((s) => new Set(s).add(awayKey));
    if (card && !demoCards) void getBridge().stack.collapse(card).catch(() => {});
  }, [gone, awayKey, card, demoCards, dispatch, setAgain]);

  // With 对话气泡 off, a finished line of hers and a new thought leave at once; one of her own goes unread.
  const quietLine = quiet && !commOpen && bar?.phase === 'linger' ? bar : null;
  useEffect(() => {
    if (!quietLine) return;
    if (asksFeedback(quietLine.reason)) getBridge().desktop.unread({ kind: 'line', id: quietLine.id, text: quietLine.text });
    dispatch({ type: 'close', id: quietLine.id });
  }, [quietLine?.id, dispatch]);
  const quietThought = quiet && !commOpen ? thought : null;
  useEffect(() => {
    if (!quietThought) return;
    getBridge().desktop.unread({ kind: 'thought', id: quietThought.id, text: quietThought.text });
    keepShownThought(quietThought.id);
    setGoneThoughts((g) => new Set(g).add(quietThought.id));
  }, [quietThought?.id]);

  const said = main != null && !gone;
  const ownId = own?.id ?? null;
  useEffect(() => {
    if (said && ownId != null && hovered && !commOpen) seen.current = ownId;
  }, [said, ownId, hovered, commOpen]);
  // The reminder is seen only where a body below draws `main`: when neither the 通讯窗, a drop card nor an approval covers it and she is on screen.
  useSeenReceipt(dueIds, !demoCards && due != null && pick === `card:${due.id}` && said && !commOpen && !cards.drop && !confirm && !docked);
  // A thought shown once, then replaced or put away, does not come back.
  const showingThought = said && !docked && !cards.drop && !confirm && awayKey?.startsWith('thought:') ? awayKey.slice('thought:'.length) : null;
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
    <Acts key={replyTo?.id ?? 'idle'} replyLabel={t('bubble.reply')} onReply={() => input.reply(text, replyTo)} vote={vote} onStop={stop} />
  ) : stop ? <StopAct onStop={stop} /> : null;
  const close = onClose && <CloseAct onClose={onClose} />;
  // Her line keeps one key from thinking to its end, so the card stays as it grows.
  const textKey = pick ?? 'none';
  // The width is taken once per text: a final text on one row of 288 px gets its own, anything else 320; what joins it later
  // (a side answer under her line) widens it.
  const tier = useRef({ key: '', width: CARD_W });
  if (said && (tier.current.key !== textKey || (wide && tier.current.width < CARD_W))) {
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
    mode = 'comm';
    const closeComm = () => {
      input.close();
      past.clear();
      // What she said in it does not pop up again over her head.
      for (const e of input.log) {
        if (e.kind !== 'her') continue;
        if (e.of === 'thought') setGoneThoughts((s) => new Set(s).add(e.bar.id));
        else dispatch({ type: 'close', id: e.bar.id });
        if (again?.id === e.bar.id) setAgain(null);
      }
    };
    body = (
      <CommWindow name={state?.character?.name ?? t('common:nav.operator')} log={input.log} error={input.error} go={go} onClose={closeComm}
        onOpenChat={(turn) => {
          if (turn) openChat(turn);
          else go({ page: 'chat' });
          closeComm();
        }}>
        <BubbleInput open={input.open} state={state} attachment={input.attachment} onDrop={input.drop} onClose={closeComm} onSent={input.said} />
      </CommWindow>
    );
  } else if (cards.drop) {
    // The user's own drop of a moment ago comes before an approval waiting on them; it has the approval's room.
    mode = 'confirm';
    const { offer, act: dropAct, close: closeDrop } = cards.drop;
    body = (
      <DropCard key={offer.card.id} kind={offer.kind} items={offer.card.items} truncated={offer.card.truncated} acts={offer.acts} tail={tail === 'top' ? null : tail}
        busy={offer.busy} note={offer.note} onAct={dropAct} onClose={closeDrop} />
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
    if (said && stacked && !strip) mode = 'stack';
    const notes = (
      <>
        {notice && (
          <p key={notice.n} className={`${bubble.note} ${bubble.fade}`} role="status">
            {notice.text}
          </p>
        )}
        {replyTo?.id != null && feedbackError === replyTo.id && <p className={bubble.err} role="status">{t('bubble.feedbackFailed')}</p>}
        {cards.dropError && <p className={bubble.err} role="alert">{cards.dropError}</p>}
        {input.error && <p className={bubble.err} role="alert">{input.error}</p>}
      </>
    );
    body = said && strip ? (
      <NoticeStrip key={textKey} tone={strip.tone} icon={strip.icon} word={strip.word} time={time} text={strip.card ? undefined : text} one={one} close={close} timer={timer}>
        {strip.card && main}
        {notes}
      </NoticeStrip>
    ) : (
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
        speaking={said && line && playing}
        hovered={hovered}
      >
        {said && main}
        {notes}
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
  const subtitled = docked && bar && !commOpen && !quiet;
  // Only her line alone runs free in the subtitle; an approval under it keeps its size.
  const sized = shown && !(subtitled && lastMode.current === 'text') ? lastMode.current : null;
  const sizing = sized
    ? ({
        width: sized === 'comm' ? COMM_W + 2 * PAD_X : PANEL_W,
        height: (sized === 'comm' ? 2 * PAD_X : PAD_TOP + PAD_BOTTOM) + CARD_MAX_H[sized] + (sized === 'text' || sized === 'stack' ? ACTS_H : 0),
        '--card-max': `${CARD_MAX_H[sized]}px`,
      } as CSSProperties)
    : undefined;
  const alpha = { '--bubble-a': String(state?.bubbleOpacity ?? BUBBLE_ALPHA) } as CSSProperties;

  return (
    <div ref={rootRef} className={styles.root} style={{ ...sizing, ...alpha }} data-mode={sized ?? undefined} data-surface-root="bubble" data-side={anchor?.side} data-docked={anchor?.docked ?? undefined}>
      {subtitled && (
        <div ref={subHover.ref} {...subHover.handlers} className={styles.sub}>
          <Subtitle
            bar={bar}
            side={side}
            name={state?.character?.name ?? ''}
            onOpen={input.expand}
            go={go}
            acts={
              bar.phase === 'thinking' ? (
                stopOf(bar) && <StopAct onStop={stopOf(bar)!} />
              ) : (
                <Acts
                  key={bar.id}
                  onReply={() => input.reply(bar.text, bar.phase === 'error' ? undefined : { kind: 'line', id: bar.id })}
                  vote={bar.phase !== 'error' && asksFeedback(bar.reason) ? voteOn(bar.id) : null}
                  onStop={stopOf(bar)}
                />
              )
            }
            close={
              bar.phase !== 'thinking' && (
                <CloseAct
                  onClose={() => {
                    if (bar.phase !== 'error' && asksFeedback(bar.reason)) void feedback(bar.id, 'dismissed');
                    dispatch({ type: 'close', id: bar.id });
                  }}
                />
              )
            }
            timer={line ? timer : null}
            speaking={playing}
            hovered={subHover.hovered}
          />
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
