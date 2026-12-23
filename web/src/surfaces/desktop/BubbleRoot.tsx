import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopAnchor, type DockReason, type SayReplyTo, type UnreadItem } from '../../bridge';
import { AgentdCallError, post, seg } from '../../bridge/agentd';
import type { TurnCancelResponse } from '../../bridge/agentd-routes.generated';
import { collapseCard } from '../../bridge/stackCards';
import { completeReminder } from '../../data/reminders';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { formatAgo } from '../../domain/time';
import { unmasked } from '../../i18n/unmask';
import { navRoute, type NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { Btn } from '../../ui/Btn';
import type { IconName } from '../../ui/Icon';
import type { KitGlyphName } from '../../ui/game/KitGlyph';
import { AvatarLoadingStackCard } from '../stack/cards/AvatarLoadingStackCard';
import { VoiceHintStackCard } from '../stack/cards/VoiceHintStackCard';
import { useHover } from '../stack/useHover';
import { useStackActions } from '../stack/useStackActions';
import { Acts, type ActsProps, CloseAct, StopAct, type Vote } from './bubble/Acts';
import { bubbleAlpha } from './bubble/alpha';
import { BubbleInput } from './bubble/BubbleInput';
import { CommWindow } from './bubble/CommWindow';
import { ConfirmCard } from './bubble/ConfirmCard';
import { DropCard } from './bubble/DropCard';
import { bubbleCards, bubbleLine, bubblePresence, bubbleTalk, commLog } from './bubble/demo';
import { HeadBubble, type BubbleKind } from './bubble/HeadBubble';
import { NoticeStrip, StripOut, type NoticeTone } from './bubble/NoticeStrip';
import { pickShown, type Shown } from './bubble/rank';
import { keepShownThought, shownThoughts } from './bubble/shownThoughts';
import { Speech } from './bubble/Speech';
import { isLong, TalkFloat, useHead } from './bubble/TalkFloat';
import { Thought } from './bubble/Thought';
import { sayOrWhy, why } from './bubble/why';
import { useBubbleCards } from './bubble/useBubbleCards';
import { CARD_W, useCardWidth } from './bubble/useCardWidth';
import { useCollapse } from './bubble/useCollapse';
import { saidBar, useQuickInput, type SentLine } from './bubble/useQuickInput';
import { useHold, useSpeech } from './bubble/useSpeech';
import { rowId, useTalkLog, type Heard, type TalkRow } from './bubble/useTalkLog';
import { asksFeedback, ERROR_MS, failedThere, failOf, isLive, lingerMs, type Bar } from './comm/commReducer';
import { Subtitle } from './comm/Subtitle';
import { useAnchor } from './hooks/useAnchor';
import { NOTICE_MS, useCommands } from './hooks/useCommands';
import { useContentSize } from './hooks/useContentSize';
import { useDeskPage } from './hooks/useDeskPage';
import { useDesktopState } from './hooks/useDesktopState';
import { useMountedLog } from './hooks/useMountedLog';
import { usePresence } from './hooks/usePresence';
import { useRegions } from './hooks/useRegions';
import { fakeDemo, readPresence } from './tags/presence';
import bubble from './bubble/Bubble.module.css';
import styles from './BubbleRoot.module.css';

/** Docked for these, she is not on screen to point at: her line shows as a subtitle under the menu bar. */
const SUBTITLE: DockReason[] = ['hidden', 'fullscreen', 'offscreen', 'stale'];
/** How long a result's strip stays. */
const DONE_MS = 4000;
/** How long the last card stays, then fades (`.leaving`), once there is nothing left to say. */
const LEAVE_MS = 500;

/** `.root`'s padding: room for the tail, ✕ on the card's corner (6 px out) and a notice strip's (11 px out). */
const PAD_X = 16;
const PAD_TOP = 22;
const PAD_BOTTOM = 16;
/** The tallest card per mode: the text card is padding 13 + kind row 22 + five 24 px lines + one action row 32 + padding 15;
 *  the approval holds a four-line command, a wrapped title and a note; the talk float and the 通讯窗 it turns into are as
 *  tall as they are wide, so 回复 does not resize the panel; a long reply's float (`isLong`) is wider and taller. */
const CARD_MAX_H = { text: 202, talk: 420, long: 640, confirm: 300, comm: 420 };
type Mode = keyof typeof CARD_MAX_H;
/** The hover actions' room under the text card, or over it while the tail is at its bottom; ✕ reaches 6 px into it. */
const ACTS_H = 40;
const PANEL_W = CARD_W + 2 * PAD_X;
/** The talk float's and the 通讯窗's width; their panel has PAD_X all round. */
const COMM_W = 420;
/** The talk float's width for a long reply (`isLong`). */
const LONG_W = 560;
/** The float stays its newest line's time and this much for each line above it, MAX_TALK_MS at most. */
const TALK_ROW_MS = 1500;
const MAX_TALK_MS = 20_000;

const logError = (e: unknown) => console.error('bubble', e);

/** A value that goes back to null NOTICE_MS after it was last set. */
function useBrief<T>() {
  const [value, set] = useState<T | null>(null);
  useEffect(() => {
    if (value == null) return;
    const timer = setTimeout(() => set(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return [value, set] as const;
}

/** The panel's fixed size in `mode`. */
function panelSize(mode: Mode): CSSProperties {
  const framed = mode === 'comm' || mode === 'talk' || mode === 'long';
  // A long reply's float takes at most 60% of the screen's height.
  const max = mode === 'long' ? Math.min(CARD_MAX_H.long, Math.round(window.screen.availHeight * 0.6)) : CARD_MAX_H[mode];
  return {
    width: mode === 'long' ? LONG_W + 2 * PAD_X : framed ? COMM_W + 2 * PAD_X : PANEL_W,
    height: (framed ? 2 * PAD_X : PAD_TOP + PAD_BOTTOM) + max + (mode === 'text' ? ACTS_H : 0),
    '--card-max': `${max}px`,
  } as CSSProperties;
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

/** What the bubble takes from its anchor. */
const placeOf = (a: DesktopAnchor | null) => ({ docked: a?.docked ?? null, side: a?.side, tail: tailOf(a) });

/** What the bubble says now, and what goes with it. */
interface Say {
  /** Its words as they are drawn; without it a strip draws `text` as its bold line. */
  main?: ReactNode;
  text: string;
  /** A system event shows in the notice strip, with its kind's colour, icon and word. */
  strip?: { tone: NoticeTone; icon: IconName | KitGlyphName; word: string; time?: string; sub?: string | undefined; tag?: string };
  kind?: BubbleKind;
  /** The next step it always shows. */
  one?: ReactNode;
  stop?: (() => void) | null;
  /** How long it stays; absent, until it is closed or replaced. */
  ms?: number | undefined;
  replyTo?: SayReplyTo;
  onClose?: () => void;
  vote?: ActsProps['vote'];
  /** Her own line or a thought: unread once its time puts it away unseen. */
  own?: UnreadItem | undefined;
  /** It is her line from the reducer. */
  line?: boolean;
  /** The card keeps the standard width whatever its text: it has a row of buttons, or text still coming. */
  wide?: boolean;
}

/**
 * `stack.html#/bubble`, the bubble beside her head, only while there is something to say: an approval on the white paper
 * card, else her line or a new thought in the bubble, or a system event (a due reminder, a failure, a result, usage, a
 * voice hint) in the notice strip, one at a time by rank; each goes after its time (an approval and a due reminder stay). 快速输入 opens as
 * the 通讯窗, which takes her lines while open and keeps everything else back until it closes. Native sizes and places the panel.
 */
export function BubbleRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const still = useDeskPage();

  const anchor = useAnchor(placeOf);
  const state = useDesktopState((s) => s && {
    tts: s.tts, playback: s.playback, showBubble: s.showBubble, bubbleOpacity: s.bubbleOpacity, character: s.character, plugins: s.plugins,
    pips: { voice: s.pips.voice }, dock: { talking: s.dock.talking },
  });
  const plugins = usePlugins();
  const [demo] = useState(() => {
    const name = fakeDemo();
    return { name, cards: bubbleCards(name), line: bubbleLine(name), log: commLog(name), talk: bubbleTalk(name) };
  });
  const pushed = usePresence();
  const { thought: latest } = useMemo(() => readPresence(bubblePresence(pushed, demo.name)), [pushed, demo]);
  const input = useQuickInput(demo.log);
  const { notice, unfold, again, setAgain } = useCommands();
  // Feedback stays attached to the originating line as the bubble content changes.
  const [voted, setVoted] = useState<{ id: string; value: Vote } | null>(null);
  // Her own lines and thoughts the user hovered or voted on while they showed, and those already gone unread: not again.
  const seen = useRef(new Set<string>());
  const reported = useRef(new Set<string>());
  // Lines whose 停止 is on its way, and those agentd answered not_stopped: it answers a repeat on them as if it spared the line.
  const stops = useRef(new Set<string>());
  // Lines a 停止 here cut, and the last of them while 已停止 shows where 停止 was pressed, never on an approval or drop card.
  const [cut, setCut] = useState<ReadonlySet<string>>(() => new Set());
  const [stopped, setStopped] = useBrief<string>();
  const [feedbackError, setFeedbackError] = useState<{ id: string; reason: string } | null>(null);
  const [actionError, setActionError] = useBrief<string>();
  const { ref: hoverRef, hovered, handlers } = useHover<HTMLDivElement>();
  const subHover = useHover<HTMLDivElement>();
  // agentd's `speak` already leaves out a character without a voice profile and 静音.
  const voiceOn = state?.tts !== 'off' && state?.tts !== 'unreachable';
  const { bar, side, before, deleted, dispatch, preparing, heldForVoice } = useSpeech(demo.line, still, hovered || subHover.hovered, state?.playback ?? {}, voiceOn);
  // After useSpeech: the shell replays the events that woke the bubble to the first `/feed` subscriber alone.
  const cards = useBubbleCards(demo.cards, plugins.personal_agent);
  const commOpen = input.open != null;
  // 对话气泡 off: her lines and thoughts draw nothing here, and her own go unread once finished.
  const quiet = state?.showBubble === false;
  // A decision that did not go out (a declined native confirm, busy, offline) shows on the approval card, else under the
  // card that asked, the drop card, the 通讯窗 or the subtitle bar, whichever shows, for NOTICE_MS.
  const [decideNote, setDecideNote] = useBrief<{ text: string; danger: boolean }>();
  const { act } = useStackActions({ toast: setDecideNote }, (id) => cards.all.find((c) => c.id === id));

  // 去处理 from the status mark unfolds the approval ✕ put away, until the next one is folded.
  const [unfolded, setUnfolded] = useState(false);
  useEffect(() => {
    if (unfold > 0) setUnfolded(true);
  }, [unfold]);
  const confirm = cards.approvals[0] ?? (unfolded ? cards.folded[0] : undefined) ?? null;
  const waiting = cards.approvals.length + cards.folded.length - (confirm ? 1 : 0);
  // A note belongs to the card it was said on: an approval card coming or going drops it.
  const [noteOn, setNoteOn] = useState(confirm?.id ?? null);
  if ((confirm?.id ?? null) !== noteOn) {
    setNoteOn(confirm?.id ?? null);
    setDecideNote(null);
  }

  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useContentSize(rootRef);
  useMountedLog('bubble');

  const bridge = getBridge();
  const openChat = (id: string) => bridge.window.openMain(`/chat?turn=${encodeURIComponent(id)}`);
  const go = (to: NavTarget) => bridge.window.openMain(navRoute(to));
  const stopFailed = (e: unknown) => setActionError(t('bubble.stopFailed', { reason: why(e) }));
  // 停止 ends the line in agentd (a side line's spares the foreground run) and her voice while it plays; ✕ only hides the line.
  const stopOf = (b: Bar) => {
    const turn = isLive(b);
    const speaking = b.utterance != null && state?.playback?.[b.utterance] === 'playing';
    if (!turn && !speaking) return null;
    return () => {
      if (turn) {
        const repeat = stops.current.has(b.id);
        stops.current.add(b.id);
        void post<TurnCancelResponse>('/turn/cancel', { reason: 'client_cancel', line_id: b.id }).then(
          ({ cancelled }) => {
            stops.current.delete(b.id);
            if (cancelled.line) {
              // A line cut before its first word leaves no card to say so.
              setActionError(null);
              setStopped(b.id);
              setCut((s) => new Set([...s, b.id]));
            } else if (!repeat) {
              // agentd spares the role's running answer when the stop does not reach its line: her reply still comes.
              setActionError(t('bubble.stopIgnored'));
            }
          },
          (e: unknown) => {
            if (!(e instanceof AgentdCallError && e.code === 'not_stopped')) stops.current.delete(b.id);
            stopFailed(e);
          },
        );
      }
      if (speaking) void bridge.avatar.stopSpeech().catch(stopFailed);
    };
  };
  const sent = (text: string, since: number, line?: SentLine) => {
    input.said(text, since, line);
    talk.said(text, since);
  };
  // Failed lines whose 重试 is going or went: each is sent again once, and once more only if that did not go out.
  const [retried, setRetried] = useState<ReadonlySet<string>>(() => new Set());
  /** 重试 on her failed answer to a 快速输入 line still in the log: the same request again. */
  const retryOf = (b: Bar) => {
    const request = input.log.flatMap((e) => (e.kind === 'you' && e.sent?.line === b.id ? [e.sent.request] : []))[0];
    // Another window may be in front by now, so a line that took the one in front is not sent again.
    if (!failedThere(b) || !request || request.attachWindow || retried.has(b.id)) return undefined;
    return () => {
      const since = Date.now();
      setRetried((s) => new Set([...s, b.id]));
      void sayOrWhy(request, (line) => sent(request.text, since, { line, request })).then((failed) => {
        if (failed == null) return;
        setRetried((s) => new Set([...s].filter((id) => id !== b.id)));
        setDecideNote({ text: failed, danger: true });
      });
    };
  };
  const feedback = (id: string, value: Vote | 'dismissed') => post('/feedback', { line_id: id, value });
  const voteOn = (id: string): ActsProps['vote'] => ({
    sent: voted?.id === id ? voted.value : null,
    send: (value) => {
      seen.current.add(id);
      setFeedbackError(null);
      // Pressed at once, so a second vote cannot go out before agentd answers the first.
      setVoted({ id, value });
      void feedback(id, value).catch((e: unknown) => {
        setVoted((v) => (v?.id === id ? null : v));
        setFeedbackError({ id, reason: why(e) });
      });
    },
  });
  const closeLine = (b: Bar) => {
    if (b.phase !== 'error' && asksFeedback(b.reason)) void feedback(b.id, 'dismissed').catch(logError);
    dispatch({ type: 'close', id: b.id });
  };
  /** Her own line or thought put away unseen goes to agentd's 未读, which the status chip counts. */
  const putUnread = (item: UnreadItem) => post('/desktop/inbox/unread', item).then(() => void reported.current.add(item.id));
  const unseen = (id: string) => !seen.current.has(id) && !reported.current.has(id);
  const docked = anchor.docked && SUBTITLE.includes(anchor.docked) ? anchor.docked : null;
  const due = cards.reminder;

  // A thought pops up once: a thought already shown, here or on an earlier page, or put away, does not come back.
  const [goneThoughts, setGoneThoughts] = useState<ReadonlySet<string>>(() => new Set(shownThoughts()));
  const dropThought = (id: string) => setGoneThoughts((s) => new Set([...s, id]));
  const thought = latest && !goneThoughts.has(latest.id) ? latest : null;

  // A 屏幕识读 receipt and the push-to-talk card while she listens draw nothing: the status column shows them.
  const lookId = cards.look?.id ?? null;
  useEffect(() => {
    if (lookId == null || demo.cards) return;
    const t = setTimeout(() => void collapseCard(lookId).catch(logError), NOTICE_MS);
    return () => clearTimeout(t);
  }, [lookId, demo]);
  const hint = cards.voice?.phase === 'listening' ? null : cards.voice;
  const broken = cards.loading?.phase === 'failed' ? cards.loading : null;
  // Stack cards put away here: their stack drops them from the next push, a demo never.
  const [putAway, setPutAway] = useState<ReadonlySet<string>>(() => new Set());
  const hideCard = (id: string) => setPutAway((s) => new Set([...s, `card:${id}`]));
  const putCard = (id: string) => {
    hideCard(id);
    if (!demo.cards) void collapseCard(id).catch(logError);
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
    [cards.brief && `card:${cards.brief.id}`, 7],
    [hint && `card:${hint.id}`, 7],
  ];
  // Docked, only her line draws (in the subtitle bar), so nothing else may take its place and stop its time.
  const queue = ranked
    .filter((e): e is [string, number] => typeof e[0] === 'string' && !putAway.has(e[0]) && (!docked || e[0].startsWith('line:')))
    .sort((a, b) => a[1] - b[1]);
  const showing = useRef<Shown>({ pick: null, waited: new Map() });
  showing.current = pickShown(queue, showing.current.pick, showing.current.waited);
  const { pick } = showing.current;
  const lineShown = bar != null && pick === `line:${bar.id}`;
  // Her voice still saying a line is not its words stopping.
  useHold(bar, lineShown || heldForVoice, hovered || subHover.hovered || playing, dispatch);

  // Her lines and thoughts go into the talk as they come, each replaced line too; once she has said two or more lately
  // the talk float shows them together.
  const talk = useTalkLog(demo.talk);
  // Her line that ran out by the reducer's clock while something else showed goes as one put away does: a finished one of
  // her own the user did not see goes unread.
  const lingered = useRef<string | null>(null);
  if (bar?.phase === 'linger') lingered.current = bar.id;
  const ranOut = bar?.phase === 'fading' && !lineShown ? bar : null;
  useEffect(() => {
    if (!ranOut) return;
    talk.hide();
    const { id, text, reason } = ranOut;
    if (id === lingered.current && asksFeedback(reason) && unseen(id)) void putUnread({ kind: 'line', id, text }).catch(logError);
  }, [ranOut?.id, talk]);
  const forgotten = useRef<readonly string[]>([]);
  for (const c of deleted) if (!forgotten.current.includes(c)) talk.forget(c);
  forgotten.current = deleted;
  const forget = input.forget;
  useEffect(() => {
    for (const c of deleted) forget(c);
  }, [deleted, forget]);
  const head = useHead();
  const beforeSeen = useRef<readonly Bar[]>([]);
  const fresh = before.filter((b) => !beforeSeen.current.includes(b));
  beforeSeen.current = before;
  const current = lineShown ? bar.id : thought && pick === `thought:${thought.id}` ? thought.id : null;
  const heard: Heard[] = quiet
    ? []
    : [
        ...fresh.map((b) => ({ of: 'line' as const, bar: b })),
        ...(bar && bar.phase !== 'fading' ? [{ of: 'line' as const, bar }] : []),
        ...(thought && current === thought.id ? [{ of: 'thought' as const, bar: saidBar(thought.id, thought.text) }] : []),
      ];
  // A thinking line that never said a word has no row once something else is said.
  const rows = talk.hear(heard).filter((r) => r.kind === 'you' || r.bar.text.trim() || rowId(r) === current);
  const herRows = rows.filter((r): r is Extract<TalkRow, { kind: 'her' }> => r.kind === 'her');
  const floated = current != null && !commOpen && !confirm && !docked && !cards.drop && herRows.length >= 2;
  // The float's rows go into the 通讯窗's log first, in their order, when it opens from them.
  const floatRows = useRef<typeof herRows>([]);
  if (floated) floatRows.current = herRows;
  else if (!commOpen) floatRows.current = [];
  const hear = input.hear;
  const toComm = () => {
    for (const r of floatRows.current) hear(r.bar, r.of);
  };
  useEffect(() => {
    if (commOpen) toComm();
  }, [commOpen]);
  // While the 通讯窗 is open her lines go into its log, one replaced within the same render first; a line in the log goes on
  // taking its words while the 通讯窗 is closed.
  const logged = useRef<readonly Bar[]>(before);
  const inLog = input.log;
  useEffect(() => {
    const replaced = before.filter((b) => !logged.current.includes(b));
    logged.current = before;
    // A line 停止 cut before its first word leaves no bar, so the log ends it; one of a deleted conversation leaves the log.
    for (const e of inLog) {
      if (e.kind !== 'her' || !isLive(e.bar) || !cut.has(e.bar.id) || (e.bar.conversation != null && deleted.includes(e.bar.conversation))) continue;
      if (![...before, bar, side].some((n) => n?.id === e.bar.id)) hear({ ...e.bar, phase: 'interrupted' });
    }
    for (const b of [...replaced, bar, side]) {
      if (b && b.phase !== 'fading' && (commOpen || inLog.some((e) => e.kind === 'her' && e.bar.id === b.id))) hear(b);
    }
  }, [commOpen, bar, side, before, inLog, hear, cut, deleted]);

  /** A result, failure or notice of the stack in the strip, until ✕ or its time puts it away. */
  const event = (id: string, text: string, ms: number, strip: Say['strip'], one?: ReactNode): Say => ({ text, ms, strip, one, onClose: () => putCard(id) });
  const link = (label: string, onClick: () => void) => <Btn variant="link" size="sm" onClick={onClick}>{label}</Btn>;
  const say = ((): Say | null => {
    if (again && pick?.startsWith('again:')) {
      const reopened = saidBar(again.id, again.text);
      return {
        main: again.kind === 'thought'
          ? <Thought thought={{ id: again.id, text: again.text, offer: null, reply: null }} />
          : <Speech bar={reopened} onOpen={() => input.expand(reopened)} />,
        text: again.text,
        replyTo: { kind: again.kind, id: again.id },
        onClose: () => setAgain(null),
        ms: lingerMs(again.text),
      };
    }
    if (due && pick === `card:${due.id}`) {
      // A `reminder_due` announce card may merge several commitments.
      const revisions = Object.entries(due.commitment_revisions ?? {});
      const ids = revisions.map(([id]) => id);
      return {
        text: unmasked(due.title),
        strip: { tone: 'remind', icon: 'ui_main_menu_notice_btn', word: t('bubble.kind.remind'), sub: due.body, time: formatAgo(Date.now() - due.at) },
        // A missed reminder's card names no commitment to put off.
        one: ids.length > 0 && link(t('bubble.snooze15'), () => act({ type: 'snooze', id: due.id, commitments: ids, minutes: 15 })),
        // It has no time of its own: it stays until 关闭, the only sign the user saw it (agentd's seen settles a one-off, and
        // its card leaves the stack). A failed complete keeps the card up, so 关闭 can be pressed again.
        onClose: () => void Promise.all(revisions.map(([id, revision]) => post(`/commitments/${seg(id)}/seen`, { revision }).catch(logError)))
          .then(() => Promise.all(ids.map(completeReminder)))
          .then(
            () => {
              setActionError(null);
              // agentd drops the card of the commitments it settled itself.
              (ids.length > 0 ? hideCard : putCard)(due.id);
            },
            (e: unknown) => setActionError(t('stack.toast.completeFailed', { reason: why(e) })),
          ),
      };
    }
    const { failed, done, usage, brief } = cards;
    if (failed && pick === `card:${failed.id}`)
      return event(failed.id, t('bubble.failed', { title: failed.title, reason: failed.reason }), ERROR_MS, { tone: 'error', icon: 'warn', word: t('common:status.error') },
        link(t('common:actions.viewDetails'), () => go({ page: 'tasks', sel: failed.task_id })));
    if (broken && pick === `card:${broken.id}`)
      return { main: <AvatarLoadingStackCard card={broken} act={act} />, text: broken.title, strip: { tone: 'error', icon: 'warn', word: t('common:status.error') } };
    if (done && pick === `card:${done.id}`)
      return event(done.id, done.title, DONE_MS, { tone: 'done', icon: 'narrate', word: t('common:status.completed'), sub: done.body, tag: t('bubble.new'), time: t('bubble.justNow') },
        link(t('common:actions.open'), () => go(done.task_id ? { page: 'tasks', sel: done.task_id } : { page: 'tasks' })));
    if (usage && pick === `card:${usage.id}`)
      return event(usage.id, usage.title, lingerMs(usage.title), { tone: 'warn', icon: 'info', word: t('bubble.kind.usage'), time: formatClock(usage.at) },
        link(t('bubble.adjustLimit'), () => go({ page: 'settings', group: 'kernel', item: 'capUsd' })));
    if (brief && pick === `card:${brief.id}`)
      return event(brief.id, brief.title, lingerMs(brief.title + (brief.body ?? '')), { tone: 'done', icon: 'narrate', word: t('bubble.kind.brief'), sub: brief.body, time: formatClock(brief.at) });
    if (hint && pick === `card:${hint.id}`)
      return { main: <VoiceHintStackCard card={hint} act={act} />, text: hint.title, strip: { tone: 'warn', icon: hint.phase === 'mic_denied' ? 'mic' : 'voice', word: t('plugins:voice') } };
    if (lineShown && bar.phase === 'error') {
      const { reason, next } = failOf(bar);
      const retry = retryOf(bar);
      return {
        // In the float it says why in the error colour, without the kind row.
        kind: floated ? 'speech' : 'error',
        main: <p className={floated ? bubble.err : bubble.text}>{reason}</p>,
        text: bar.text,
        one: (
          <span className={bubble.acts}>
            {next && <Btn variant="ghost" size="sm" onClick={() => go(next.to)}>{next.label}</Btn>}
            {retry && <Btn variant="ghost" size="sm" onClick={retry}>{t('common:actions.retry')}</Btn>}
            <Btn variant="text" size="sm" onClick={() => openChat(bar.id)}>{t('common:actions.viewDetails')}</Btn>
          </span>
        ),
        // Clauses already spoken go on after the line failed.
        stop: docked ? stopOf(bar) : null,
        onClose: () => closeLine(bar),
        line: true,
        wide: true,
      };
    }
    if (lineShown && bar.phase === 'thinking') return { main: <Speech bar={bar} onOpen={() => input.expand(bar)} />, text: '', stop: stopOf(bar), line: true, wide: true };
    if (lineShown) {
      const ended = bar.phase === 'linger';
      const item = { kind: 'line' as const, id: bar.id };
      return {
        main: (
          <>
            <Speech bar={bar} onOpen={() => input.expand(bar)} />
            {preparing && <p className={bubble.note} role="status">{t('bubble.voicePreparing')}</p>}
          </>
        ),
        text: bar.text,
        stop: stopOf(bar),
        replyTo: item,
        vote: asksFeedback(bar.reason) ? voteOn(bar.id) : null,
        onClose: () => closeLine(bar),
        ms: ended ? lingerMs(bar.text) : undefined,
        own: ended && asksFeedback(bar.reason) ? { ...item, text: bar.text } : undefined,
        line: true,
        wide: !ended,
      };
    }
    if (thought && pick === `thought:${thought.id}`) {
      const { id, text } = thought;
      return {
        main: <Thought thought={thought} />,
        text,
        replyTo: { kind: 'thought', id },
        vote: voteOn(id),
        onClose: () => {
          void feedback(id, 'dismissed').catch(logError);
          dropThought(id);
        },
        ms: lingerMs(text),
        own: { kind: 'thought', id, text },
        wide: Boolean(thought.offer && thought.reply),
      };
    }
    return null;
  })();
  const { text = '', strip, one, stop = null, replyTo, vote = null, line = false } = say ?? {};
  // A side session's answer shows under her line.
  const main = line && side ? (
    <div className={bubble.main}>
      {say?.main}
      <Speech bar={side} onOpen={() => input.expand(side)} go={go} retry={retryOf(side)} />
    </div>
  ) : say?.main;
  // The float stays longer for each line above the newest.
  const stay = say?.ms != null && floated ? Math.min(MAX_TALK_MS, say.ms + TALK_ROW_MS * (herRows.length - 1)) : say?.ms;
  // ✕ on what she says puts the whole talk away, so her next line starts alone; the subtitle keeps its line before.
  const onClose = say?.onClose && (() => {
    if (current != null && !docked) talk.clear();
    say.onClose?.();
  });
  // Her own lines and thoughts shown now: unread once their time puts them away unseen.
  const owns: UnreadItem[] = floated
    ? herRows.filter((r) => r.of === 'thought' || asksFeedback(r.bar.reason)).map((r) => ({ kind: r.of, id: r.bar.id, text: r.bar.text }))
    : say?.own ? [say.own] : [];

  // Her voice says her line in its own utterance; a thought's utterance is not named, and no line plays while it shows.
  const voicing = line ? heldForVoice : pick === `thought:${thought?.id}` && Object.values(state?.playback ?? {}).includes('playing');
  // Her own lines and thoughts its time puts away unseen go unread first; one agentd did not keep stays until its next time.
  const keepUnread = () => {
    const pending = docked ? [] : owns.filter((o) => unseen(o.id));
    return pending.length > 0 ? Promise.all(pending.map(putUnread)) : undefined;
  };
  // Docked, only her line shows (in the subtitle bar), so only it runs out.
  const awayKey = stay != null ? pick : null;
  const away = awayKey == null || stay == null || cards.drop || confirm || (docked && !line) ? null : { key: awayKey, ms: stay };
  const { collapsed, timer } = useCollapse(away, still, hovered || subHover.hovered || commOpen, voicing, keepUnread);
  // What went away stays away: a thought by its id, her line out of the reducer, a stack card in native's history.
  useEffect(() => {
    if (!collapsed || awayKey == null) return;
    if (!awayKey.startsWith('card:')) talk.hide();
    if (awayKey.startsWith('line:')) dispatch({ type: 'close', id: awayKey.slice('line:'.length) });
    if (awayKey.startsWith('again:')) setAgain(null);
    if (awayKey.startsWith('card:')) putCard(awayKey.slice('card:'.length));
  }, [collapsed, awayKey]);

  // With 对话气泡 off, a finished line of hers and a new thought leave at once; one of her own goes unread.
  const quietLine = quiet && !commOpen && bar?.phase === 'linger' ? bar : null;
  useEffect(() => {
    if (!quietLine) return;
    if (asksFeedback(quietLine.reason)) void putUnread({ kind: 'line', id: quietLine.id, text: quietLine.text }).catch(logError);
    dispatch({ type: 'close', id: quietLine.id });
  }, [quietLine?.id, dispatch]);
  const quietThought = quiet && !commOpen ? thought : null;
  useEffect(() => {
    if (!quietThought) return;
    void putUnread({ kind: 'thought', id: quietThought.id, text: quietThought.text }).catch(logError);
    keepShownThought(quietThought.id);
    dropThought(quietThought.id);
  }, [quietThought?.id]);

  const said = say != null && !collapsed;
  const ownIds = owns.map((o) => o.id).join('\n');
  // Hovering a drop card or an approval in its place is not seeing her line.
  const covered = Boolean(cards.drop || confirm || docked);
  useEffect(() => {
    if (said && ownIds && hovered && !commOpen && !covered) for (const id of ownIds.split('\n')) seen.current.add(id);
  }, [said, ownIds, hovered, commOpen, covered]);
  // A thought shown once, then replaced or put away, does not come back.
  const showingThought = said && !covered && pick?.startsWith('thought:') ? pick.slice('thought:'.length) : null;
  const lastThought = useRef<string | null>(null);
  useEffect(() => {
    const was = lastThought.current;
    lastThought.current = showingThought;
    if (showingThought != null) keepShownThought(showingThought);
    if (was != null && was !== showingThought) dropThought(was);
  }, [showingThought]);
  const alert = (words: string | null) => words && <p className={bubble.err} role="alert">{words}</p>;
  const stopNote = stopped && <p className={bubble.note} role="status">{t('common:status.stopped')}</p>;
  const decideLine = decideNote && (decideNote.danger ? alert(decideNote.text) : <p className={bubble.note} role="status">{decideNote.text}</p>);
  const voteFailed = (id: string) => feedbackError != null && feedbackError.id === id && <p className={bubble.err} role="status">{t('bubble.feedbackFailed', { reason: feedbackError.reason })}</p>;
  const extra = notice || input.error || actionError || decideNote || stopped || (replyTo && voteFailed(replyTo.id));
  const tail = docked ? null : anchor.tail;
  const acts = replyTo || onClose ? (
    <Acts key={replyTo?.id ?? 'idle'} onReply={() => input.reply(text, replyTo)} vote={vote} onStop={stop} />
  ) : stop ? <StopAct onStop={stop} /> : null;
  const close = onClose && <CloseAct onClose={onClose} />;
  // Her line keeps one key from thinking to its end, so the card stays as it grows.
  const textKey = pick ?? 'none';
  const cardWidth = useCardWidth(said, textKey, text, Boolean(say?.wide || (line && side)));

  let body: ReactNode = null;
  let mode: Mode = 'text';
  if (input.open) {
    mode = 'comm';
    const closeComm = () => {
      input.close();
      talk.hide();
      // What she said in it does not pop up again over her head.
      for (const e of input.log) {
        if (e.kind !== 'her') continue;
        if (e.of === 'thought') dropThought(e.bar.id);
        // A line still coming would lose the rest of its words: it goes on over her head.
        else if (!isLive(e.bar)) dispatch({ type: 'close', id: e.bar.id });
        if (again?.id === e.bar.id) setAgain(null);
      }
    };
    // 停止 for her line still coming into it; 结束 stops it too.
    const stopComm = [bar, side].map((b) => (b && input.log.some((e) => e.kind === 'her' && e.bar.id === b.id) ? stopOf(b) : null)).find((s) => s != null) ?? null;
    body = (
      <CommWindow
        name={state?.character?.name ?? t('common:nav.operator')}
        log={input.log}
        error={input.error}
        note={
          <>
            {stopNote}
            {decideLine}
          </>
        }
        go={go}
        retryOf={retryOf}
        onStop={stopComm}
        onClose={closeComm}
      >
        <BubbleInput open={input.open} inComm={input.log.length > 0 || input.error != null} state={state} attachment={input.attachment} onDrop={input.drop} onClose={closeComm} onNote={(text) => setDecideNote({ text, danger: false })} onEnd={() => {
          stopComm?.();
          closeComm();
          talk.clear();
          input.end();
        }} onSent={sent} />
      </CommWindow>
    );
  } else if (cards.drop) {
    // The user's own drop of a moment ago comes before an approval waiting on them; it has the approval's room.
    mode = 'confirm';
    const { offer, act: dropAct, close: closeDrop } = cards.drop;
    body = (
      <DropCard key={offer.card.id} kind={offer.kind} items={offer.card.items} truncated={offer.card.truncated} acts={offer.acts} tail={tail === 'top' ? null : tail}
        busy={offer.busy} waiting={offer.waiting} note={offer.note ?? decideNote?.text ?? null} onAct={dropAct} onClose={closeDrop} />
    );
  } else if (confirm) {
    mode = 'confirm';
    // Docked, it shows under the subtitle bar.
    body = (
      <ConfirmCard key={confirm.id} card={confirm} more={waiting} tail={tail === 'top' ? null : tail} note={decideNote?.text ?? null} act={(a) => {
        if (a.type === 'collapse') setUnfolded(false);
        act(a);
      }} />
    );
  } else if (!docked && (said || extra)) {
    const notes = (
      <>
        {notice && (
          <p key={notice.n} className={`${bubble.note} ${bubble.fade}`} role="status">
            {notice.text}
          </p>
        )}
        {replyTo && voteFailed(replyTo.id)}
        {alert(actionError)}
        {stopNote}
        {decideLine}
        {alert(input.error)}
      </>
    );
    if (said && floated) mode = rows.some((r) => r.kind === 'her' && rowId(r) === current && isLong(r.bar.text)) ? 'long' : 'talk';
    body = said && floated ? (
      <TalkFloat
        key="talk"
        name={state?.character?.name ?? t('common:nav.operator')}
        head={head}
        rows={rows}
        current={current}
        live={main}
        onRead={openChat}
        onOpen={(r) => {
          toComm();
          input.expand(r.bar);
        }}
        onReply={() => {
          toComm();
          input.reply(text, replyTo);
        }}
        vote={vote}
        onStop={stop}
        close={close}
        speaking={line && playing}
        notes={
          <>
            {one && <div className={bubble.btns}>{one}</div>}
            {notes}
          </>
        }
      />
    ) : said && strip ? (
      <NoticeStrip key={textKey} {...strip} title={main ? undefined : text} one={one} close={close} timer={timer}>
        {main}
        {notes}
      </NoticeStrip>
    ) : (
      <HeadBubble
        kind={said ? say.kind ?? 'speech' : 'notice'}
        tail={tail}
        width={said ? cardWidth : CARD_W}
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
  const sizing = sized ? panelSize(sized) : undefined;

  return (
    <div ref={rootRef} className={styles.root} style={{ ...sizing, ...bubbleAlpha(state) }} data-mode={sized ?? undefined} data-surface-root="bubble" data-side={anchor.side} data-docked={anchor.docked ?? undefined}>
      {subtitled && (
        <div ref={subHover.ref} {...subHover.handlers} className={styles.sub}>
          <Subtitle
            bar={bar}
            side={side}
            prev={herRows.filter((r) => r.bar.id !== bar.id && r.bar.text.trim()).at(-1)?.bar.text ?? null}
            name={state?.character?.name ?? ''}
            onOpen={input.expand}
            go={go}
            retryOf={retryOf}
            acts={acts}
            close={close}
            timer={line ? timer : null}
            speaking={playing}
            hovered={subHover.hovered}
          />
          {alert(actionError)}
          {stopNote}
          {!confirm && decideLine}
          {voteFailed(bar.id)}
        </div>
      )}
      {shown && (
        <div ref={hoverRef} {...handlers} className={leaving ? styles.leaving : undefined} inert={leaving} aria-hidden={leaving || undefined}>
          {leaving && <StripOut root={hoverRef} leaveMs={LEAVE_MS} />}
          {shown}
        </div>
      )}
    </div>
  );
}
