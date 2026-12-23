import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AgentdResponse, type DesktopAnchor, type DesktopState, type DockReason, type SayReplyTo, type UnreadItem } from '../../bridge';
import { post, seg } from '../../bridge/agentd';
import type { TurnCancelResponse } from '../../bridge/agentd-routes.generated';
import { collapseCard } from '../../bridge/stackCards';
import { completeReminder } from '../../data/reminders';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { failureText } from '../../domain/errorText';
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
import { keepRecent } from './bubble/recent';
import { keepShownThought, shownThoughts } from './bubble/shownThoughts';
import { Speech } from './bubble/Speech';
import { isLong, TalkFloat, useHead } from './bubble/TalkFloat';
import { Thought } from './bubble/Thought';
import { why } from './bubble/why';
import { useBubbleCards } from './bubble/useBubbleCards';
import { CARD_W, useCardWidth } from './bubble/useCardWidth';
import { useCollapse, type CollapseTarget } from './bubble/useCollapse';
import { saidBar, useQuickInput } from './bubble/useQuickInput';
import { useHold, useSpeech } from './bubble/useSpeech';
import { rowId, useTalkLog, type Heard, type TalkRow } from './bubble/useTalkLog';
import { asksFeedback, ERROR_MS, failOf, isLive, lingerMs, type Bar } from './comm/commReducer';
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
const NO_PLAYBACK: NonNullable<DesktopState['playback']> = {};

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

/** Why a request agentd or the bridge answered without success did not go through, in words. */
const refusal = (res: AgentdResponse<unknown>) => failureText({ status: res.status, code: res.error?.code, detail: res.error?.detail }).text;
const collapseFailed = (e: unknown) => console.error('bubble: card not put away', e);
const dismissFailed = (e: unknown) => console.error('bubble: dismissed feedback failed', e);
const seenFailed = (e: unknown) => console.error('bubble: reminder seen not recorded', e);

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

/**
 * `stack.html#/bubble`, the bubble beside her head, only while there is something to say: an approval on the white paper
 * card, else her line or a new thought in the bubble, or a system event (a due reminder, a failure, a result, usage, a
 * voice hint) in the notice strip, one at a time by rank; each goes after its time (an approval and a due reminder stay). 快速输入 opens as
 * the 通讯窗, which takes her lines while open and keeps everything else back until it closes. Native sizes and places the panel.
 */
/** Her line or thought put away unseen goes to agentd's 未读, which the status chip counts. */
const putUnread = (item: UnreadItem) => void post('/desktop/inbox/unread', item).catch((e) => console.error('unread not kept', e));

export function BubbleRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const still = useDeskPage();

  const anchor = useAnchor(placeOf);
  const state = useDesktopState((s) => s && {
    tts: s.tts, playback: s.playback, showBubble: s.showBubble, bubbleOpacity: s.bubbleOpacity, character: s.character, plugins: s.plugins,
    pips: { voice: s.pips.voice }, dock: { talking: s.dock.talking },
  });
  const plugins = usePlugins();
  const [demo] = useState(fakeDemo);
  const [demoCards] = useState(() => bubbleCards(demo));
  const [demoLine] = useState(() => bubbleLine(demo));
  const [demoLog] = useState(() => commLog(demo));
  const [demoTalk] = useState(() => bubbleTalk(demo));
  const pushed = usePresence();
  const presence = useMemo(() => bubblePresence(pushed, demo), [pushed, demo]);
  const view = useMemo(() => readPresence(presence), [presence]);
  const input = useQuickInput(demoLog);
  const { notice, unfold, again, setAgain } = useCommands();
  // Feedback stays attached to the originating line as the bubble content changes.
  const [voted, setVoted] = useState<{ id: string; value: Vote } | null>(null);
  // Her own lines and thoughts the user hovered or voted on while they showed, and those already gone unread: not again.
  const seen = useRef<ReadonlySet<string>>(new Set());
  const reported = useRef<ReadonlySet<string>>(new Set());
  // 停止s in flight per line, and lines agentd answered not_stopped (its cut still runs there) until another of their stops
  // settles: agentd answers a repeat on a cut line as if it spared the line.
  const stopsOut = useRef(new Map<string, number>());
  const stopHeld = useRef(new Set<string>());
  // Lines a 停止 here cut, and the last of them while 已停止 shows where 停止 was pressed, never on an approval or drop card.
  const [cut, setCut] = useState<ReadonlySet<string>>(() => new Set());
  const [stopped, setStopped] = useState<string | null>(null);
  useEffect(() => {
    if (!stopped) return;
    const timer = setTimeout(() => setStopped(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [stopped]);
  const [feedbackError, setFeedbackError] = useState<{ id: string; reason: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    if (!actionError) return;
    const timer = setTimeout(() => setActionError(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [actionError]);
  const { ref: hoverRef, hovered, handlers } = useHover<HTMLDivElement>();
  const subHover = useHover<HTMLDivElement>();
  // agentd's `speak` already leaves out a character without a voice profile and 静音.
  const voiceOn = state?.tts !== 'off' && state?.tts !== 'unreachable';
  const { bar, side, before, deleted, dispatch, preparing, heldForVoice } = useSpeech(demoLine, still, hovered || subHover.hovered, state?.playback ?? NO_PLAYBACK, voiceOn);
  // After useSpeech: the shell replays the events that woke the bubble to the first `/feed` subscriber alone.
  const cards = useBubbleCards(demoCards, plugins.personal_agent);
  const commOpen = input.open != null;
  // 对话气泡 off: her lines and thoughts draw nothing here, and her own go unread once finished.
  const quiet = state?.showBubble === false;
  const all = cards.all;
  // A decision that did not go out (a declined native confirm, busy, offline) shows on the approval card, else under the
  // card that asked, the drop card, the 通讯窗 or the subtitle bar, whichever shows, for NOTICE_MS.
  const [decideNote, setDecideNote] = useState<{ text: string; danger: boolean } | null>(null);
  useEffect(() => {
    if (!decideNote) return;
    const t = setTimeout(() => setDecideNote(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [decideNote]);
  const { act } = useStackActions({ toast: (t) => setDecideNote(t && { text: t.text, danger: t.tone === 'danger' }) }, (id) => all.find((c) => c.id === id));

  // 去处理 from the status mark unfolds the approval ✕ put away, until the next one is folded.
  const [unfolded, setUnfolded] = useState(0);
  useEffect(() => {
    if (unfold > 0) setUnfolded(unfold);
  }, [unfold]);
  const confirm = cards.approvals[0] ?? (unfolded > 0 ? (cards.folded[0] ?? null) : null);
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
  // 停止 ends the line in agentd (a side line's spares the foreground run) and her voice while it plays; ✕ only hides the line.
  const stopOf = (b: Bar) => {
    const turn = isLive(b);
    const speaking = b.utterance != null && state?.playback?.[b.utterance] === 'playing';
    if (!turn && !speaking) return null;
    return () => {
      if (turn) {
        const repeat = stopsOut.current.has(b.id) || stopHeld.current.has(b.id);
        stopsOut.current.set(b.id, (stopsOut.current.get(b.id) ?? 0) + 1);
        const settled = (notStopped: boolean) => {
          const left = (stopsOut.current.get(b.id) ?? 1) - 1;
          if (left > 0) stopsOut.current.set(b.id, left);
          else stopsOut.current.delete(b.id);
          if (notStopped) stopHeld.current.add(b.id);
          else stopHeld.current.delete(b.id);
        };
        void bridge.agentd.request<TurnCancelResponse>('POST', '/turn/cancel', { reason: 'client_cancel', line_id: b.id }).then(
          (res) => {
            settled(res.error?.code === 'not_stopped');
            if (res.status < 200 || res.status >= 300) {
              setActionError(t('bubble.stopFailed', { reason: refusal(res) }));
            } else if (res.body?.cancelled.line === false) {
              // agentd spares the role's running answer when the stop does not reach its line: her reply still comes.
              if (!repeat) setActionError(t('bubble.stopIgnored'));
            } else {
              // A line cut before its first word leaves no card to say so.
              setActionError(null);
              setStopped(b.id);
              setCut((s) => keepRecent(s, b.id));
            }
          },
          (e: unknown) => {
            settled(false);
            setActionError(t('bubble.stopFailed', { reason: why(e) }));
          },
        );
      }
      if (speaking) {
        void bridge.avatar.stopSpeech().catch((e: unknown) => {
          setActionError(t('bubble.stopFailed', { reason: why(e) }));
        });
      }
    };
  };
  const feedback = (id: string, value: Vote | 'dismissed') => bridge.agentd.request('POST', '/feedback', { line_id: id, value });
  const voteOn = (id: string): ActsProps['vote'] => ({
    sent: voted?.id === id ? voted.value : null,
    send: (value) => {
      seen.current = keepRecent(seen.current, id);
      setFeedbackError(null);
      // Pressed at once, so a second vote cannot go out before agentd answers the first.
      setVoted({ id, value });
      const failed = (reason: string) => {
        setVoted((v) => (v?.id === id && v.value === value ? null : v));
        setFeedbackError({ id, reason });
      };
      void feedback(id, value).then((res) => {
        if (res.status !== 200) failed(refusal(res));
      }, (e: unknown) => failed(why(e)));
    },
  });
  const docked = anchor.docked && SUBTITLE.includes(anchor.docked) ? anchor.docked : null;
  const due = cards.reminder;
  // A `reminder_due` announce card may merge several commitments.
  const dueIds = Object.keys(due?.commitment_revisions ?? {});

  // A thought pops up once: a thought already shown, here or on an earlier page, or put away, does not come back.
  const [goneThoughts, setGoneThoughts] = useState<ReadonlySet<string>>(() => new Set(shownThoughts()));
  const thought = view.thought && !goneThoughts.has(view.thought.id) ? view.thought : null;

  // A 屏幕识读 receipt and the push-to-talk card while she listens draw nothing: the status column shows them.
  const lookId = cards.look?.id ?? null;
  useEffect(() => {
    if (lookId == null || demoCards) return;
    const t = setTimeout(() => void collapseCard(lookId).catch(collapseFailed), NOTICE_MS);
    return () => clearTimeout(t);
  }, [lookId, demoCards]);
  const hint = cards.voice?.phase === 'listening' ? null : cards.voice;
  const broken = cards.loading?.phase === 'failed' ? cards.loading : null;
  // Stack cards put away here: their stack drops them from the next push, a demo never.
  const [putAway, setPutAway] = useState<ReadonlySet<string>>(() => new Set());
  const putCard = (id: string) => {
    setPutAway((s) => keepRecent(s, `card:${id}`));
    if (!demoCards) void collapseCard(id).catch(collapseFailed);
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
  const talk = useTalkLog(demoTalk);
  // Her line that ran out by the reducer's clock while something else showed goes as one put away does: a finished one of
  // her own the user did not see goes unread.
  const lingered = useRef<string | null>(null);
  if (bar?.phase === 'linger') lingered.current = bar.id;
  const ranOut = bar?.phase === 'fading' && !lineShown ? bar : null;
  useEffect(() => {
    if (!ranOut) return;
    talk.hide();
    const { id, text, reason } = ranOut;
    if (id !== lingered.current || !asksFeedback(reason) || seen.current.has(id) || reported.current.has(id)) return;
    post('/desktop/inbox/unread', { kind: 'line', id, text })
      .then(() => void (reported.current = keepRecent(reported.current, id)))
      .catch((e) => console.error('unread not kept', e));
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
  const current = bar && pick === `line:${bar.id}` ? bar.id : thought && pick === `thought:${thought.id}` ? thought.id : null;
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
    if (commOpen) for (const r of floatRows.current) hear(r.bar, r.of);
  }, [commOpen, hear]);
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

  let kind: BubbleKind = 'speech';
  /** A system event shows in the notice strip, with its kind's colour, icon and word. */
  let strip: { tone: NoticeTone; icon?: IconName | KitGlyphName; word: string; card?: boolean } | null = null;
  let main: ReactNode = null;
  let text = '';
  let time: string | undefined;
  // The strip's small second line and its 新.
  let sub: string | undefined;
  let tag: string | undefined;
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
      ? <Thought thought={{ id: again.id, text: again.text, offer: null, reply: null }} />
      : <Speech bar={reopened} onOpen={() => input.expand(reopened)} />;
    text = again.text;
    replyTo = { kind: again.kind, id: again.id };
    onClose = () => setAgain(null);
    away = { key: `again:${again.kind}:${again.id}`, text: again.text, ms: lingerMs(again.text) };
  } else if (due && pick === `card:${due.id}`) {
    strip = { tone: 'remind', word: t('bubble.kind.remind') };
    text = unmasked(due.title);
    main = <p className={bubble.text}>{text}</p>;
    sub = due.body;
    time = formatAgo(Date.now() - due.at);
    card = due.id;
    if (due.repeats)
      one = <Btn variant="link" size="sm" onClick={() => act({ type: 'snooze', id: due.id, commitments: dueIds, minutes: 15 })}>{t('bubble.snooze15')}</Btn>;
    // It has no time of its own: it stays until 关闭, the only sign the user saw it (agentd's seen settles a one-off, and
    // its card leaves the stack). A failed complete keeps the card up, so 关闭 can be pressed again.
    const revisions = Object.entries(due.commitment_revisions ?? {});
    onClose = () => void Promise.all(revisions.map(([id, revision]) => post(`/commitments/${seg(id)}/seen`, { revision }).catch(seenFailed)))
      .then(() => Promise.all(dueIds.map(completeReminder)))
      .then(
        () => {
          setActionError(null);
          putCard(due.id);
        },
        (e: unknown) => setActionError(t('stack.toast.completeFailed', { reason: why(e) })),
      );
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
    strip = { tone: 'done', icon: 'narrate', word: t('common:status.completed') };
    main = <p className={bubble.text}>{d.title}</p>;
    text = d.title;
    sub = d.body;
    tag = t('bubble.new');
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
  } else if (cards.brief && pick === `card:${cards.brief.id}`) {
    const n = cards.brief;
    strip = { tone: 'done', icon: 'narrate', word: t('bubble.kind.brief') };
    main = <p className={bubble.text}>{n.title}</p>;
    text = n.title;
    sub = n.body;
    time = formatClock(n.at);
    card = n.id;
    onClose = () => putCard(n.id);
    away = { key: pick, text, ms: lingerMs(text + (n.body ?? '')) };
  } else if (hint && pick === `card:${hint.id}`) {
    strip = { tone: 'warn', icon: hint.phase === 'mic_denied' ? 'mic' : 'voice', word: t('plugins:voice'), card: true };
    main = <VoiceHintStackCard card={hint} act={act} />;
    text = hint.title;
  } else if (bar && pick === `line:${bar.id}` && bar.phase === 'error') {
    const { reason, next } = failOf(bar);
    // In the float it says why in the error colour, without the kind row.
    if (!floated) kind = 'error';
    main = <p className={floated ? bubble.err : bubble.text}>{reason}</p>;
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
    main = <Speech bar={bar} onOpen={() => input.expand(bar)} />;
    stop = stopOf(bar);
    line = true;
    wide = true;
  } else if (bar && pick === `line:${bar.id}`) {
    main = (
      <>
        <Speech bar={bar} onOpen={() => input.expand(bar)} />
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
      if (asksFeedback(bar.reason)) void feedback(bar.id, 'dismissed').catch(dismissFailed);
      dispatch({ type: 'close', id: bar.id });
    };
    if (bar.phase === 'linger') away = { key: `line:${bar.id}`, text: bar.text, ms: lingerMs(bar.text) };
    if (bar.phase === 'linger' && asksFeedback(bar.reason)) own = { kind: 'line', id: bar.id, text: bar.text };
  } else if (thought && pick === `thought:${thought.id}`) {
    main = <Thought thought={thought} />;
    text = thought.text;
    replyTo = { kind: 'thought', id: thought.id };
    vote = voteOn(thought.id);
    onClose = () => {
      void feedback(thought.id, 'dismissed').catch(dismissFailed);
      setGoneThoughts((s) => keepRecent(s, thought.id));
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
        <Speech bar={side} onOpen={() => input.expand(side)} go={go} />
      </div>
    );
  }
  // The float stays longer for each line above the newest.
  if (floated && away) away = { ...away, ms: Math.min(MAX_TALK_MS, away.ms + TALK_ROW_MS * (herRows.length - 1)) };
  // ✕ on what she says puts the whole talk away, so her next line starts alone.
  const closeNewest = onClose;
  if (current != null && closeNewest) onClose = () => {
    talk.clear();
    closeNewest();
  };
  // Her own lines and thoughts shown now: unread once their time puts them away unseen.
  const owns: UnreadItem[] = floated
    ? herRows.filter((r) => r.of === 'thought' || asksFeedback(r.bar.reason)).map((r) => ({ kind: r.of, id: r.bar.id, text: r.bar.text }))
    : own
      ? [own]
      : [];

  // Docked, only her line shows (in the subtitle bar), so only it runs out.
  // Her voice says her line in its own utterance; a thought's utterance is not named, and no line plays while it shows.
  const voicing = line ? heldForVoice : pick === `thought:${thought?.id}` && Object.values(state?.playback ?? NO_PLAYBACK).includes('playing');
  // Her own lines and thoughts its time puts away unseen go unread first; one agentd did not keep stays until its next time.
  const keepUnread = () => {
    const pending = docked ? [] : owns.filter((o) => !seen.current.has(o.id) && !reported.current.has(o.id));
    if (pending.length === 0) return undefined;
    return Promise.all(pending.map((o) => post('/desktop/inbox/unread', o).then(() => void (reported.current = keepRecent(reported.current, o.id)))));
  };
  const { collapsed, timer } = useCollapse(cards.drop || confirm || (docked && !line) ? null : away, still, hovered || subHover.hovered || input.open != null, voicing, keepUnread);
  // What went away stays away: a thought by its id, her line out of the reducer, a stack card in native's history.
  const awayKey = away?.key ?? null;
  useEffect(() => {
    if (!collapsed || awayKey == null) return;
    if (!awayKey.startsWith('card:')) talk.hide();
    if (awayKey.startsWith('line:')) dispatch({ type: 'close', id: awayKey.slice('line:'.length) });
    if (awayKey.startsWith('again:')) setAgain(null);
    if (card) setPutAway((s) => keepRecent(s, awayKey));
    if (card && !demoCards) void collapseCard(card).catch(collapseFailed);
  }, [collapsed, awayKey, card, demoCards, dispatch, setAgain]);

  // With 对话气泡 off, a finished line of hers and a new thought leave at once; one of her own goes unread.
  const quietLine = quiet && !commOpen && bar?.phase === 'linger' ? bar : null;
  useEffect(() => {
    if (!quietLine) return;
    if (asksFeedback(quietLine.reason)) putUnread({ kind: 'line', id: quietLine.id, text: quietLine.text });
    dispatch({ type: 'close', id: quietLine.id });
  }, [quietLine?.id, dispatch]);
  const quietThought = quiet && !commOpen ? thought : null;
  useEffect(() => {
    if (!quietThought) return;
    putUnread({ kind: 'thought', id: quietThought.id, text: quietThought.text });
    keepShownThought(quietThought.id);
    setGoneThoughts((g) => keepRecent(g, quietThought.id));
  }, [quietThought?.id]);

  const said = main != null && !collapsed;
  const ownIds = owns.map((o) => o.id).join('\n');
  // Hovering a drop card or an approval in its place is not seeing her line.
  const covered = Boolean(cards.drop || confirm || docked);
  useEffect(() => {
    if (said && ownIds && hovered && !commOpen && !covered) seen.current = keepRecent(seen.current, ...ownIds.split('\n'));
  }, [said, ownIds, hovered, commOpen, covered]);
  // A thought shown once, then replaced or put away, does not come back.
  const showingThought = said && !docked && !cards.drop && !confirm && awayKey?.startsWith('thought:') ? awayKey.slice('thought:'.length) : null;
  const lastThought = useRef<string | null>(null);
  useEffect(() => {
    const was = lastThought.current;
    lastThought.current = showingThought;
    if (showingThought != null) keepShownThought(showingThought);
    if (was != null && was !== showingThought) setGoneThoughts((g) => keepRecent(g, was));
  }, [showingThought]);
  const stopNote = stopped && <p className={bubble.note} role="status">{t('common:status.stopped')}</p>;
  const extra = notice != null || input.error != null || actionError != null || decideNote != null || stopped != null || (replyTo?.id != null && feedbackError?.id === replyTo.id);
  const tail = docked ? null : anchor.tail;
  const acts = replyTo || onClose ? (
    <Acts key={replyTo?.id ?? 'idle'} replyLabel={t('bubble.reply')} onReply={() => input.reply(text, replyTo)} vote={vote} onStop={stop} />
  ) : stop ? <StopAct onStop={stop} /> : null;
  const close = onClose && <CloseAct onClose={onClose} />;
  // Her line keeps one key from thinking to its end, so the card stays as it grows.
  const textKey = pick ?? 'none';
  const cardWidth = useCardWidth(said, textKey, text, wide, Boolean(time));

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
        if (e.of === 'thought') setGoneThoughts((s) => keepRecent(s, e.bar.id));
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
            {decideNote && <p className={decideNote.danger ? bubble.err : bubble.note} role={decideNote.danger ? 'alert' : 'status'}>{decideNote.text}</p>}
          </>
        }
        go={go}
        onStop={stopComm}
        onClose={closeComm}
      >
        <BubbleInput open={input.open} inComm={input.log.length > 0 || input.error != null} state={state} attachment={input.attachment} onDrop={input.drop} onClose={closeComm} onNote={(text) => setDecideNote({ text, danger: false })} onEnd={() => {
          stopComm?.();
          closeComm();
          talk.clear();
          input.end();
        }} onSent={(said, since) => {
          input.said(said, since);
          talk.said(said, since);
        }} />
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
        if (a.type === 'collapse') setUnfolded(0);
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
        {replyTo?.id != null && feedbackError?.id === replyTo.id && <p className={bubble.err} role="status">{t('bubble.feedbackFailed', { reason: feedbackError.reason })}</p>}
        {actionError && <p className={bubble.err} role="alert">{actionError}</p>}
        {stopNote}
        {decideNote && <p className={decideNote.danger ? bubble.err : bubble.note} role={decideNote.danger ? 'alert' : 'status'}>{decideNote.text}</p>}
        {input.error && <p className={bubble.err} role="alert">{input.error}</p>}
      </>
    );
    if (said && floated) mode = rows.some((r) => r.kind === 'her' && rowId(r) === current && isLong(r.bar.text)) ? 'long' : 'talk';
    body = said && floated && current != null ? (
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
      <NoticeStrip key={textKey} tone={strip.tone} icon={strip.icon} word={strip.word} time={time} title={strip.card ? undefined : text} sub={sub} tag={tag} one={one} close={close} timer={timer}>
        {strip.card && main}
        {notes}
      </NoticeStrip>
    ) : (
      <HeadBubble
        kind={said ? kind : 'notice'}
        time={said ? time : undefined}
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
                    if (bar.phase !== 'error' && asksFeedback(bar.reason)) void feedback(bar.id, 'dismissed').catch(dismissFailed);
                    dispatch({ type: 'close', id: bar.id });
                  }}
                />
              )
            }
            timer={line ? timer : null}
            speaking={playing}
            hovered={subHover.hovered}
          />
          {actionError && <p className={bubble.err} role="alert">{actionError}</p>}
          {stopNote}
          {decideNote && !confirm && <p className={decideNote.danger ? bubble.err : bubble.note} role={decideNote.danger ? 'alert' : 'status'}>{decideNote.text}</p>}
          {feedbackError?.id === bar.id && <p className={bubble.err} role="status">{t('bubble.feedbackFailed', { reason: feedbackError.reason })}</p>}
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
