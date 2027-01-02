import { useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopAnchor, type DockReason, type SayReplyTo, type UnreadItem } from '../../bridge';
import { AgentdCallError, get, post, seg } from '../../bridge/agentd';
import type { CharacterRuntimeResponse, TurnCancelResponse } from '../../bridge/agentd-routes.generated';
import { collapseCard } from '../../bridge/stackWatch';
import { completeReminder } from '../../data/reminders';
import { unreadTopic } from '../../../../protocol/ui-bridge/desktop.mts';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { versionOf, type CardAction } from '../../domain';
import { canRetry } from '../../domain/replyFailure';
import { formatAgo } from '../../domain/time';
import { ttsText } from '../../domain/voiceState';
import { unmasked } from '../../i18n/unmask';
import { navRoute, type NavTarget } from '../../shell/nav';
import { useMedia } from '../../ui/useMedia';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { type Drafts } from '../../features/approval';
import { Btn } from '../../ui/Btn';
import type { IconName } from '../../ui/Icon';
import { Acts, type ActsProps, CloseAct, StopAct, type Vote } from './bubble/Acts';
import { bubbleAlpha } from './bubble/alpha';
import { BubbleInput } from './bubble/BubbleInput';
import { ConfirmCard } from './bubble/ConfirmCard';
import { DropCard } from './bubble/DropCard';
import { QuestionCard } from './bubble/QuestionCard';
import { NoticeStrip, CardOut, type NoticeTone } from './bubble/NoticeStrip';
import { pickShown, type Shown } from './bubble/rank';
import { BubblePop, POP_MS } from './bubble/BubblePop';
import { isLong, Talk } from './bubble/Talk';
import { fxCalm } from '../../ui/fx/motion';
import { sayOrWhy } from './bubble/why';
import { opens, useBubbleCards } from './bubble/useBubbleCards';
import { CARD_W, useCardWidth } from './bubble/useCardWidth';
import { useCollapse } from './bubble/useCollapse';
import { useHover } from './bubble/useHover';
import { useQuickInput, type SentLine } from './bubble/useQuickInput';
import { useSelected } from './bubble/useSelected';
import { useHold, useSpeech } from './bubble/useSpeech';
import { useStackActions } from './bubble/useStackActions';
import { rowId, saidBar, useTalkLog, type Heard, type HerRow } from './bubble/useTalkLog';
import { VoiceHint } from './bubble/VoiceHint';
import { asksFeedback, ERROR_MS, failedThere, isLive, isThought, lingerMs, type Bar } from './comm/commReducer';
import { Subtitle } from './comm/Subtitle';
import { useActiveCharacter } from './hooks/useActiveCharacter';
import { useAnchor } from './hooks/useAnchor';
import { useBrief } from '../../ui/useBrief';
import { NOTICE_MS, useCommands } from './hooks/useCommands';
import { useContentSize } from './hooks/useContentSize';
import { useDeskPage } from './hooks/useDeskPage';
import { useDesktopState } from './hooks/useDesktopState';
import { useMountedLog } from './hooks/useMountedLog';
import { usePresence } from './hooks/usePresence';
import { useRegions } from './hooks/useRegions';
import { reasonOrOff } from './reason';
import bubble from './bubble/Bubble.module.css';
import styles from './BubbleRoot.module.css';

/** Docked for these, she is not on screen to point at: her line shows as a subtitle under the menu bar. */
const SUBTITLE: DockReason[] = ['hidden', 'fullscreen', 'offscreen', 'stale'];
/** How long a result's strip stays. */
const DONE_MS = 4000;
/** How long the last card stays, its way out at the end (`.leaving`), once there is nothing left to say. */
const LEAVE_MS = 500;
/** Before a bubble whose time ran out bursts, as long as one that fades holds. */
const POP_WAIT_MS = 300;

/** `.root`'s padding: room for the tail and the keys' shadows. */
const PAD_X = 16;
const PAD_TOP = 22;
const PAD_BOTTOM = 16;
/** The talk window's: the short lines under its plate reach 24 px down. */
const WINDOW_PAD_BOTTOM = 26;
/** The panel's px per mode, for its tallest card; the input alone and the window share one size, so 回复 does not resize the panel. */
const CARD_MAX_H = { text: 202, talk: 460, long: 640 };
type Mode = keyof typeof CARD_MAX_H;
/** What waits for the user has its own room: alone, or under the open input. */
const ASK_MAX_H = { confirm: 300, question: 420 };
/** `.both`'s gap. */
const ASK_GAP = 22;
/** The hover actions' room under the text card, or over it while the tail is at its bottom. */
const ACTS_H = 40;
const PANEL_W = CARD_W + 2 * PAD_X;
/** The talk panel's inner width, which the input alone fills, and a passage's. */
const TALK_W = 420;
const LONG_W = 560;
/** The window stays its newest line's time and this much for each line above it, MAX_TALK_MS at most. */
const TALK_ROW_MS = 1500;
const MAX_TALK_MS = 20_000;
/** How long the window stays once the input closed and she says nothing. */
const REST_MS = 4000;

const logError = (e: unknown) => console.error('bubble', e);

/** The panel's fixed size for a card in `mode`, what waits in `askH` px, or one over the other. */
function panelSize(mode: Mode | null, askH: number): CSSProperties {
  if (!mode) return { width: PANEL_W, height: PAD_TOP + PAD_BOTTOM + askH };
  const framed = mode === 'talk' || mode === 'long';
  const under = askH && askH + ASK_GAP;
  // The window takes at most 60% of the screen's height, and leaves the card under it its room.
  const { availHeight } = window.screen;
  const max = framed ? Math.min(CARD_MAX_H[mode], Math.round(availHeight * 0.6), availHeight - under - PAD_X - WINDOW_PAD_BOTTOM) : CARD_MAX_H[mode];
  return {
    width: mode === 'long' ? LONG_W + 2 * PAD_X : framed ? TALK_W + 2 * PAD_X : PANEL_W,
    height: (framed ? PAD_X + WINDOW_PAD_BOTTOM : PAD_TOP + PAD_BOTTOM) + max + under + (mode === 'text' ? ACTS_H : 0),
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
  text: string;
  /** A system event shows in the notice strip, with its kind's colour, icon and word. */
  strip?: { tone: NoticeTone; icon: IconName; word: string; time?: string; sub?: string | undefined; tag?: string };
  /** What the strip shows under its words. */
  under?: ReactNode;
  /** The next step the strip always shows. */
  one?: ReactNode;
  /** How long it stays; absent, until it is closed or replaced. */
  ms?: number | undefined;
  replyTo?: SayReplyTo;
  onClose?: () => void;
  vote?: ActsProps['vote'];
  /** Her own line or a thought: unread once its time runs out unseen. */
  own?: UnreadItem | undefined;
  /** It is her line from the reducer. */
  line?: boolean;
  /** The card keeps the standard width whatever its text: it has a row of buttons, or text still coming. */
  wide?: boolean;
}

/** `stack.html#/bubble`, beside her head: one line, thought or system event at a time by rank, which an approval, a question of hers or a
 *  drop takes the place of. The open input holds all back but those three, which show under it. */
export function BubbleRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins', 'chat']);
  const still = useDeskPage();

  const anchor = useAnchor(placeOf);
  const state = useDesktopState((s) => s && {
    tts: s.tts, playback: s.playback, showBubble: s.showBubble, bubbleOpacity: s.bubbleOpacity, fanStickers: s.fanStickers, character: s.character, plugins: s.plugins,
    pips: { voice: s.pips.voice }, away: s.away, hidden: s.hidden, performing: s.performing, blur: s.blur,
  });
  // The glass is opaque under these.
  const opaque = useMedia('(prefers-reduced-transparency: reduce), (prefers-contrast: more)');
  const plugins = usePlugins();
  const input = useQuickInput();
  // She dances or follows a video: only what the user opens or drops, and the shell's answer to it, shows here.
  const performing = state?.performing === true;
  const { notice, unfold, again: openedUnread, setAgain } = useCommands();
  // Feedback stays attached to the originating line as the bubble content changes.
  const [voted, setVoted] = useState<{ id: string; value: Vote } | null>(null);
  // Her own lines and thoughts the user saw, and those already gone unread: not again.
  const seen = useRef(new Set<string>());
  const reported = useRef(new Set<string>());
  // The utterance that says each line.
  const voiceOf = useRef(new Map<string, string>());
  // Lines whose 停止 is on its way, and those agentd answered not_stopped: it answers a repeat on them as if it spared the line.
  const stops = useRef(new Set<string>());
  // Lines a 停止 here cut, and the last of them while 已停止 shows where 停止 was pressed, never on an approval or drop card.
  const [cut, setCut] = useState<ReadonlySet<string>>(() => new Set());
  const [stopped, setStopped] = useBrief<string>(NOTICE_MS);
  const [feedbackError, setFeedbackError] = useState<{ id: string; reason: string } | null>(null);
  const [actionError, setActionError] = useBrief<string>(NOTICE_MS);
  const { ref: hoverRef, attach, hovered: pointed, handlers } = useHover<HTMLDivElement>();
  // Words being selected keep the window as the pointer on it does, wherever the pointer went.
  const selected = useSelected(input.lend, input.takeBack);
  const hovered = pointed || selected;
  const subHover = useHover<HTMLDivElement>();
  // agentd's `speak` already leaves out a character without a voice profile and 静音.
  const voiceOn = state?.tts !== 'off' && state?.tts !== 'unreachable';
  const { bar, side, before, deleted, dispatch, preparing, heldForVoice } = useSpeech(still, hovered || subHover.hovered, state?.playback ?? {}, voiceOn);
  const talk = useTalkLog();
  const forgotten = useRef(deleted);
  const removals = deleted.slice(forgotten.current.length);
  forgotten.current = deleted;
  const cleared = removals.some((d) => d.conversation === null);
  const withdrawn = (item: UnreadItem) => cleared || removals.some((d) => d.conversation === unreadTopic(item));
  const again = openedUnread && !withdrawn(openedUnread) ? openedUnread : null;
  if (!again && openedUnread) setAgain(null);
  // Opening took it out of 未读: one that another replaces before it showed goes back.
  const opened = useRef<{ item: UnreadItem; shown: boolean } | null>(null);
  if (opened.current && withdrawn(opened.current.item)) opened.current = null;
  for (const deletion of removals) {
    const gone = talk.forget(deletion);
    if (input.open?.replyTo && (cleared || gone.has(input.open.replyTo.id))) input.unquote();
  }
  // After useSpeech: the shell replays the events that woke the bubble to the first `/feed` subscriber alone.
  const cards = useBubbleCards(plugins.personal_agent);
  // When her engine was last mended, epoch s: a line that failed before it can be sent again.
  const [mendedAt, setMendedAt] = useState<number | null>(null);
  const talks = state?.plugins.includes('light_ai') === true;
  useEffect(() => {
    if (!talks) return;
    let newest = 0;
    const read = (mine = ++newest) => void get<CharacterRuntimeResponse>('/character/runtime').then((r) => {
      if (mine === newest) setMendedAt(r.mended_at);
    }, logError);
    read();
    return getBridge().feed.subscribe((e) => {
      if (e.event === 'runtime') read();
    }, () => read());
  }, [talks]);
  const typing = input.open != null;
  // 对话气泡 off, or so: her lines and thoughts draw nothing here, and her own go unread once finished.
  const quiet = state?.showBubble === false || performing;
  // A decision that did not go out (busy, offline) shows on the approval card, else under the
  // card that asked, the drop card, the talk or the subtitle bar, whichever shows, for NOTICE_MS.
  const [decideNote, setDecideNote] = useBrief<{ text: string; danger: boolean }>(NOTICE_MS);
  const { act } = useStackActions({ toast: setDecideNote });
  /** Files let go on the talk go where a drop on her does; of those left because her engine opens none it says so as the chat's does. */
  const takeFiles = (files: File[]) => {
    const refused = (reason: string, danger: boolean) => setDecideNote({ text: t('chat:composer.noAttach', { reason }), danger });
    void opens(plugins.personal_agent).then((agent) => getBridge().desktop.drop(files, agent)).then(
      (taken) => taken || refused(offReason('personal_agent'), false),
      (e: unknown) => refused(reasonOrOff(e), true),
    );
  };

  // 去处理 from the status mark unfolds the card ✕ put away, until the next one is folded.
  const [unfolded, setUnfolded] = useState(false);
  useEffect(() => {
    if (unfold > 0) setUnfolded(true);
  }, [unfold]);
  const asks = performing ? [] : unfolded ? [...cards.asks, ...cards.folded] : cards.asks;
  // The question the user is answering stays, whatever comes; its words outlive its card.
  const [heldId, setHeldId] = useState<string | null>(null);
  const drafts = useRef(new Map<string, Drafts>());
  const ask = asks.find((c) => c.id === heldId) ?? asks[0] ?? null;
  useEffect(() => input.takeBack, [ask?.id, cards.drop == null]);
  const waiting = cards.asks.length + cards.folded.length - (ask ? 1 : 0);
  // A note belongs to the card it was said on: such a card coming or going drops it.
  const [noteOn, setNoteOn] = useState(ask?.id ?? null);
  if ((ask?.id ?? null) !== noteOn) {
    setNoteOn(ask?.id ?? null);
    setDecideNote(null);
  }

  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useContentSize(rootRef);
  useMountedLog('bubble');

  const bridge = getBridge();
  const go = (to: NavTarget) => bridge.window.openMain(navRoute(to));
  const stopFailed = (e: unknown) => setActionError(t('bubble.stopFailed', { reason: reasonOrOff(e) }));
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
  const openId = useRef<string | undefined>(undefined);
  openId.current = input.open?.id;
  const sent = (text: string, since: number, line?: SentLine) => {
    // The POST can finish after its topic was deleted while the panel was open.
    if (forgotten.current.slice(deleted.length).some((d) => line?.conversation === d.conversation)) return;
    // Her answer shows in the chat page alone.
    if (performing || line?.quiet) {
      // The talk is that of the input open now, which may be a later one.
      if (openId.current && openId.current !== input.open?.id) return;
      input.close();
      return talk.clear();
    }
    talk.said(text, since, line);
  };
  // Failed lines whose 重试 is going or went: each is sent again once, and once more only if that did not go out.
  const [retried, setRetried] = useState<ReadonlySet<string>>(() => new Set());
  const answering = usePresence()?.answering_id ?? '';
  /** 重试 on her failed answer to a 快速输入 line still in the talk, where it can help: the same request again. */
  const retryOf = (b: Bar) => {
    const rows = talk.rows();
    const failedAt = rows.find((r) => r.kind === 'her' && r.bar.id === b.id)?.at ?? Infinity;
    const request = rows.flatMap((r) => (r.kind === 'you' && r.sent?.line === b.id ? [r.sent.request] : []))[0];
    // Another window may be in front by now, so a line that took the one in front is not sent again.
    if (!failedThere(b) || !canRetry(b.error, failedAt, mendedAt) || !request || request.answering !== answering || request.attachWindow || retried.has(b.id)) return undefined;
    return () => {
      const since = Date.now();
      setRetried((s) => new Set([...s, b.id]));
      void sayOrWhy(request, (line) => sent(request.text, since, line)).then((failed) => {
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
        setFeedbackError({ id, reason: reasonOrOff(e) });
      });
    },
  });
  const closeLine = (b: Bar) => {
    if (b.phase !== 'error' && asksFeedback(b.reason)) void feedback(b.id, 'dismissed').catch(logError);
    dispatch({ type: 'close', id: b.id });
  };
  const itemOf = (b: Bar, kind: UnreadItem['kind'] = isThought(b) ? 'thought' : 'line'): UnreadItem => ({
    kind, id: b.id, text: b.text, ...(kind === 'line' && b.conversation && { conversation_id: b.conversation }),
  });
  /** Her own line or thought put away unseen goes to agentd's 未读, which the status chip counts. */
  const putUnread = (item: UnreadItem) => post('/desktop/inbox/unread', item).then(() => void reported.current.add(item.id));
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  /** The same for a line that is not drawn: agentd is asked until it keeps or refuses it, or the line's conversation is deleted. */
  const keepUnseen = (b: Bar, since = deleted.length) => void putUnread(itemOf(b)).catch((e: unknown) => {
    if (e instanceof AgentdCallError && e.status >= 400 && e.status < 500) return logError(e);
    setTimeout(() => {
      if (here.current && !forgotten.current.slice(since).some((d) => d.conversation === null || d.conversation === b.conversation)) keepUnseen(b, since);
    }, lingerMs(b.text));
  });
  const unseen = (id: string) => !seen.current.has(id) && !reported.current.has(id)
    && state?.playback?.[voiceOf.current.get(id) ?? ''] !== 'ended';
  const docked = anchor.docked && SUBTITLE.includes(anchor.docked) ? anchor.docked : null;
  const due = cards.reminder;

  // The push-to-talk card while she listens draws nothing: the status column shows it.
  const hint = cards.voice?.phase === 'listening' ? null : cards.voice;
  // Stack cards put away here: their stack drops them from the next push.
  const [putAway, setPutAway] = useState<ReadonlySet<string>>(() => new Set());
  const hideCard = (id: string) => setPutAway((s) => new Set([...s, `card:${id}`]));
  const putCard = (id: string) => {
    hideCard(id);
    void collapseCard(id).catch((e: unknown) => {
      logError(e);
      setPutAway((s) => new Set([...s].filter((key) => key !== `card:${id}`)));
    });
  };

  const thinks = bar && isThought(bar) ? bar : null;
  // What may show, by rank (lower first) and in order within a rank: her line being said, a due reminder, a failure, her
  // said line or thought, a reopened unread, a result, usage or a voice hint, then what did not work, which may stay.
  const voice = bar?.utterance != null ? state?.playback?.[bar.utterance] : undefined;
  const playing = voice === 'playing';
  const barRank = !thinks && (bar?.phase === 'thinking' || bar?.phase === 'streaming' || playing) ? 3 : bar?.phase === 'error' ? 5 : 6;
  const ranked: [string | false | null, number][] = [
    [due && `card:${due.id}`, 4],
    [cards.failed && `card:${cards.failed.id}`, 5],
    [bar && (!quiet || bar.phase === 'error') && `line:${bar.id}`, barRank],
    [again && `again:${again.kind}:${again.id}`, 6],
    [cards.done && `card:${cards.done.id}`, 7],
    [cards.usage && `card:${cards.usage.id}`, 7],
    [cards.brief && `card:${cards.brief.id}`, 7],
    [hint && `card:${hint.id}`, 7],
    [cards.fault && `card:${cards.fault.id}`, 8],
  ];
  // A card that left the stack is forgotten: agentd and the shell may give its id to another.
  const listed = ranked.map(([key]) => key);
  if ([...putAway].some((key) => !listed.includes(key))) setPutAway(new Set([...putAway].filter((key) => listed.includes(key))));
  // While she performs only the shell's answers to what the user does by voice show.
  // Docked, only her line draws (in the subtitle bar), so nothing else may take its place and stop its time.
  const queue = ranked
    .filter((e): e is [string, number] => typeof e[0] === 'string' && (!performing || e[0] === 'card:voice-hint') && !putAway.has(e[0]) && (!docked || (e[0].startsWith('line:') && !thinks)))
    .sort((a, b) => a[1] - b[1]);
  const showing = useRef<Shown>({ pick: null, waited: new Map() });
  showing.current = pickShown(queue, showing.current.pick, showing.current.waited);
  const { pick } = showing.current;
  const lineShown = bar != null && pick === `line:${bar.id}`;
  // Her voice still saying a line is not its words stopping.
  useHold(bar, lineShown || heldForVoice, hovered || subHover.hovered || playing, dispatch);

  // Her lines and thoughts go into the talk as they come, each replaced line too.
  // Her line that ran out by the reducer's clock while something else showed goes as one put away does: a finished one of
  // her own the user did not see goes unread.
  const lingered = useRef<string | null>(null);
  if (bar?.phase === 'linger') lingered.current = bar.id;
  const ranOut = bar?.phase === 'fading' && !lineShown ? bar : null;
  useEffect(() => {
    if (!ranOut) return;
    if (ranOut.id === lingered.current && asksFeedback(ranOut.reason) && unseen(ranOut.id)) keepUnseen(ranOut);
  }, [ranOut?.id]);
  const active = useActiveCharacter();
  const head = active?.head ?? null;
  const fanStickers = state?.fanStickers !== false;
  const stickerOf = (name: string | null | undefined) => {
    if (!name) return undefined;
    const one = active?.stickers?.[name];
    return one && (fanStickers || !one.fan) ? one.src : undefined;
  };
  const beforeSeen = useRef<readonly Bar[]>([]);
  const fresh = before.filter((b) => !beforeSeen.current.includes(b));
  beforeSeen.current = before;
  const reopened = again && pick === `again:${again.kind}:${again.id}` ? again : null;
  useEffect(() => {
    const last = opened.current;
    if (last?.item !== again) {
      opened.current = again && { item: again, shown: false };
      if (last && again && !last.shown) void putUnread(last.item).catch(logError);
    }
    if (reopened && opened.current) opened.current.shown = true;
  }, [again, reopened]);
  const current = lineShown ? bar.id : reopened?.id ?? null;
  // With 对话气泡 off she is heard while the user writes to her, and a failed line always.
  const hearing = !quiet || (typing && !performing);
  // A line of the talk keeps its record to its end, shown or not.
  const known = (b: Bar | null) => talk.rows().some((r) => r.kind === 'her' && r.bar.id === b?.id);
  const lines = [...fresh, bar, side].filter((b): b is Bar => b != null && b.phase !== 'fading' && (hearing || (b === bar && lineShown) || known(b)));
  // A line 停止 cut before its first word leaves no bar to end it.
  const ends = typing ? talk.rows().flatMap((r) => (r.kind === 'her' && isLive(r.bar) && cut.has(r.bar.id) && !lines.some((b) => b.id === r.bar.id) ? [{ ...r.bar, phase: 'interrupted' as const }] : [])) : [];
  const heard: Heard[] = [
    ...[...ends, ...lines].map((b) => ({ of: itemOf(b).kind, bar: b })),
    ...(reopened ? [{ of: reopened.kind, bar: saidBar(reopened.id, reopened.text, unreadTopic(reopened)) }] : []),
  ];
  const log = talk.hear(heard, typing);
  // A thinking line that never said a word has no row once something else is said.
  const rows = log.rows.filter((r) => r.kind === 'you' || r.bar.phase !== 'thinking' || r.bar.id === bar?.id || r.bar.id === side?.id);
  const herRows = rows.filter((r): r is HerRow => r.kind === 'her');
  const lately = herRows.filter((r) => r.at >= log.from || r.bar.id === current).length;
  // The input closed: the window stays REST_MS with nothing being said.
  const [rest, setRest] = useState(false);
  const resting = rest && !typing && !performing && pick == null && !docked && !ask && !cards.drop;
  useEffect(() => {
    if (rest && !resting) setRest(false);
  }, [rest, resting]);
  // The bubble grows into the window with a passage, a second line or the input, and stays one until all of it goes.
  const [over, setOver] = useState<string | null>(null);
  const held = useRef(false);
  const leavingTalk = useRef(false);
  const talking = typing || resting || current != null || heard.length > 0 || leavingTalk.current;
  const windowed = typing
    ? rows.length > 0
    : resting || (current != null && (held.current || lately >= 2 || over === current || herRows.some((r) => r.bar.id === current && isLong(r.bar.text))));
  held.current = windowed || (held.current && talking);
  useEffect(() => {
    if (talking) return;
    talk.hide();
    // The talk may come back with its lines; of the others none is left that these are about.
    const kept = new Set(talk.rows().map(rowId));
    for (const ids of [seen, reported, voiceOf, stops]) for (const id of ids.current.keys()) if (!kept.has(id)) ids.current.delete(id);
  }, [talking, talk]);
  // Gone, the window gives back the keyboard it had for selected words, unless a card's field has it now.
  useEffect(() => {
    if (!windowed && !(document.activeElement instanceof HTMLTextAreaElement)) input.takeBack();
  }, [windowed]);

  /** A result, failure or notice of the stack in the strip, until ✕ or its time puts it away. */
  const event = (id: string, text: string, ms: number | undefined, strip: Say['strip'], one?: ReactNode): Say => ({ text, ms, strip, one, onClose: () => putCard(id) });
  const link = (label: string, onClick: () => void) => <Btn variant="secondary" size="sm" onClick={onClick}>{label}</Btn>;
  const say = ((): Say | null => {
    if (reopened)
      return { text: reopened.text, replyTo: { kind: reopened.kind, id: reopened.id }, onClose: () => setAgain(null), ms: lingerMs(reopened.text) };
    if (due && pick === `card:${due.id}`) {
      // An announce card may merge several reminders.
      const reminders = Object.entries(due.timed_revisions ?? {});
      return {
        text: unmasked(due.title),
        strip: { tone: 'remind', icon: 'bell', word: t('bubble.kind.remind'), sub: due.body, time: formatAgo(Date.now() - due.at) },
        one: link(t('bubble.snooze15'), () => act({ type: 'snooze', reminders, minutes: 15 })),
        // It has no time of its own: it stays until 关闭. A failed complete keeps the card up, so 关闭 can be pressed again.
        onClose: () => void Promise.all(reminders.map(completeReminder)).then(
          () => {
            setActionError(null);
            // agentd drops the card of the reminders it settled itself.
            hideCard(due.id);
          },
          (e: unknown) => setActionError(t('stack.toast.completeFailed', { reason: reasonOrOff(e) })),
        ),
      };
    }
    const { failed, done, usage, brief, fault } = cards;
    if (failed && pick === `card:${failed.id}`)
      return event(failed.id, failed.reason ? t('bubble.failed', { title: failed.title, reason: failed.reason }) : failed.title, ERROR_MS, { tone: 'error', icon: 'warn', word: t('common:status.error') },
        failed.task_id !== '' && link(t('common:actions.viewDetails'), () => go({ page: 'tasks', sel: failed.task_id })));
    if (done && pick === `card:${done.id}`)
      return event(done.id, done.title, DONE_MS, { tone: 'done', icon: 'check', word: t('common:status.completed'), sub: done.body, tag: t('bubble.new'), time: t('bubble.justNow') },
        done.task_id !== '' && link(t('common:actions.open'), () => go(done.task_id ? { page: 'tasks', sel: done.task_id } : { page: 'tasks' })));
    if (usage && pick === `card:${usage.id}`)
      return event(usage.id, usage.title, lingerMs(usage.title), { tone: 'warn', icon: 'info', word: t('bubble.kind.usage'), time: formatClock(usage.at) },
        link(t('bubble.adjustLimit'), () => go({ page: 'settings', group: 'kernel', item: 'capUsd' })));
    if (brief && pick === `card:${brief.id}`)
      return event(brief.id, brief.title, lingerMs(brief.title + (brief.body ?? '')), { tone: 'done', icon: 'report', word: t('bubble.kind.brief'), sub: brief.body, time: formatClock(brief.at) });
    if (fault && pick === `card:${fault.id}`) {
      const { code } = fault, text = code == null ? fault.title : t('bubble.speechFailed', { why: ttsText(code) });
      return event(fault.id, text, code == null ? lingerMs(text) : undefined, { tone: 'error', icon: 'warn', word: t('common:status.error'), time: formatClock(fault.at) });
    }
    if (hint && pick === `card:${hint.id}`) {
      const denied = hint.phase === 'mic_denied';
      return {
        text: hint.title,
        strip: {
          tone: 'warn', icon: denied ? 'mic' : 'voice', word: t('plugins:voice'),
          sub: hint.text,
        },
        under: <VoiceHint key={hint.id} card={hint} act={act} />,
        one: denied && link(t('stack.voice.goPerms'), () => act({ type: 'open', to: { page: 'settings', group: 'privacy', item: 'perms' }, message: t('stack.voice.openedPerms') })),
        ...((denied || hint.phase === 'download_failed') && { onClose: () => act({ type: 'archive', id: hint.id }) }),
      };
    }
    if (lineShown && thinks) {
      const own = itemOf(thinks);
      return { text: thinks.text, replyTo: { kind: 'thought', id: thinks.id }, vote: voteOn(thinks.id), onClose: () => closeLine(thinks), ms: lingerMs(thinks.text), own, wide: Boolean(thinks.offer && thinks.reply) };
    }
    if (lineShown) {
      if (bar.phase === 'thinking') return { text: '', line: true, wide: true };
      if (bar.phase === 'error') return { text: bar.text, onClose: () => closeLine(bar), line: true, wide: true };
      const spoken = bar.phase === 'linger';
      const item = { kind: 'line' as const, id: bar.id };
      return {
        text: bar.text,
        replyTo: item,
        // A report answers work the user asked for: no vote holds one back.
        vote: asksFeedback(bar.reason) && bar.reason?.code !== 'work_report' ? voteOn(bar.id) : null,
        onClose: () => closeLine(bar),
        ms: spoken ? lingerMs(bar.text) : undefined,
        own: spoken && asksFeedback(bar.reason) ? itemOf(bar) : undefined,
        line: true,
        wide: !spoken || bar.unsaved === true,
      };
    }
    return null;
  })();
  const { text = '', strip, one, under, replyTo, vote = null, line = false } = say ?? {};
  const stop = line || typing ? (bar && !thinks && stopOf(bar)) || (side && stopOf(side)) : null;
  // The window stays longer for each line above the newest.
  const stay = resting ? REST_MS : say?.ms != null && windowed && !strip ? Math.min(MAX_TALK_MS, say.ms + TALK_ROW_MS * (lately - 1)) : say?.ms;
  /** Her rows the user has read go for good. */
  const putRows = (rows: readonly HerRow[]) => {
    for (const r of rows) {
      seen.current.add(r.bar.id);
      dispatch({ type: 'close', id: r.bar.id });
    }
  };
  /** ✕, or nothing typed for a while: all of the talk goes at once, and her next line starts alone. Over the input, a line
   *  she is still saying goes on in the bubble. */
  const closeTalk = () => {
    if (typing) input.close();
    else {
      say?.onClose?.();
      talk.clear();
    }
    setRest(false);
    if (reopened) setAgain(null);
    held.current = false;
    putRows(typing ? herRows.filter((r) => !isLive(r.bar)) : herRows);
  };
  // Her own lines and thoughts shown now: unread once their time puts them away unseen.
  const owns: UnreadItem[] = windowed && current != null
    ? herRows.filter((r) => r.of === 'thought' || asksFeedback(r.bar.reason)).map((r) => itemOf(r.bar, r.of))
    : say?.own ? [say.own] : [];

  for (const b of [...before, bar]) if (b?.utterance) voiceOf.current.set(b.id, b.utterance);
  const voicing = lineShown && heldForVoice;
  // Shown for its whole time, she is seen by a user at the computer. For one who is away her own lines and thoughts go
  // unread first; one agentd did not keep stays until its next time.
  const keepUnread = () => {
    if (!docked && !state?.away) for (const o of owns) seen.current.add(o.id);
    const pending = docked ? [] : owns.filter((o) => unseen(o.id));
    if (pending.length === 0) return undefined;
    // One after another: agentd puts each on top, and the newest is the last here.
    return pending.reduce<Promise<void>>((before, o) => before.then(() => putUnread(o)), Promise.resolve());
  };
  // Docked, only her line shows (in the subtitle bar), so only it runs out.
  const awayKey = resting ? 'rest' : stay != null ? pick : null;
  const away = awayKey == null || stay == null || cards.drop || ask || (docked && !line) ? null : { key: awayKey, ms: stay };
  const { collapsed, timer } = useCollapse(away, still, hovered || subHover.hovered || typing, voicing, keepUnread);
  // What went away stays away: her line out of the reducer, a stack card in native's history.
  useEffect(() => {
    if (!collapsed || awayKey == null) return;
    if (awayKey === 'rest') setRest(false);
    if (awayKey.startsWith('line:')) dispatch({ type: 'close', id: awayKey.slice('line:'.length) });
    if (awayKey.startsWith('again:')) setAgain(null);
    if (awayKey.startsWith('card:')) putCard(awayKey.slice('card:'.length));
  }, [collapsed, awayKey]);

  // With `quiet`, a finished line of hers leaves at once; one of her own goes unread.
  // A dance hides it from the open input too.
  const quietLine = quiet && (!typing || performing) && (bar?.phase === 'linger' || (performing && bar?.phase === 'error')) ? bar : null;
  useEffect(() => {
    if (!quietLine) return;
    if (quietLine.phase !== 'error' && asksFeedback(quietLine.reason) && unseen(quietLine.id)) keepUnseen(quietLine);
    dispatch({ type: 'close', id: quietLine.id });
  }, [quietLine?.id, dispatch]);

  const said = say != null && !collapsed;
  const ownIds = owns.map((o) => o.id).join('\n');
  // Hovering a drop card, an approval or a question in its place is not seeing her line.
  const covered = !typing && Boolean(cards.drop || ask || docked);
  useEffect(() => {
    if (said && ownIds && (hovered || typing) && !covered) for (const id of ownIds.split('\n')) seen.current.add(id);
  }, [said, ownIds, hovered, typing, covered]);
  // A due reminder on screen is seen by a user at the computer, no press needed.
  const dueSeen = !still && !state?.away && !typing && !covered && due && pick === `card:${due.id}` ? JSON.stringify(due.timed_revisions ?? {}) : null;
  useEffect(() => {
    for (const [id, revision] of Object.entries<number>(JSON.parse(dueSeen ?? '{}')))
      void post(`/timed/${seg(id)}/seen`, { revision }).catch(logError);
  }, [dueSeen]);
  const alert = (words: string | null) => words && <p className={bubble.err} role="alert">{words}</p>;
  const stopNote = stopped && <p className={bubble.note} role="status">{t('common:status.stopped')}</p>;
  const decideLine = decideNote && (decideNote.danger ? alert(decideNote.text) : <p className={bubble.note} role="status">{decideNote.text}</p>);
  const voteFailed = (id: string) => feedbackError != null && feedbackError.id === id && <p className={bubble.err} role="status">{t('bubble.feedbackFailed', { reason: feedbackError.reason })}</p>;
  const extra = notice || (!performing && (actionError || decideNote || stopped || (replyTo && voteFailed(replyTo.id))));
  const tail = docked ? null : anchor.tail;
  const answer = () => input.unfold({ quote: text, replyTo });
  // Her line keeps one key from thinking to its end, so the card stays as it grows.
  const textKey = pick ?? 'none';
  const cardWidth = useCardWidth(said, textKey, text, Boolean(say?.wide));

  let card: ReactElement | null = null;
  let mode: Mode = 'text';
  let asked: ReactElement | null = null;
  let askH = ASK_MAX_H.confirm;
  const notes = (
    <>
      {notice && (
        <p key={notice.n} className={`${bubble.note} ${bubble.fade}`} role="status">
          {notice.text}
        </p>
      )}
      {preparing && lineShown && !thinks && <p className={windowed || typing ? bubble.note : bubble.sr} role="status">{t('bubble.voicePreparing')}</p>}
      {replyTo && voteFailed(replyTo.id)}
      {alert(actionError)}
      {stopNote}
      {!ask && !cards.drop && decideLine}
    </>
  );
  if (cards.drop) {
    // The user's own drop of a moment ago comes before an approval waiting on them; it has the approval's room and its place under the open input.
    const { offer, act: dropAct, close: closeDrop } = cards.drop;
    asked = (
      <DropCard key={offer.card.id} kind={offer.kind} items={offer.card.items} truncated={offer.card.truncated} acts={offer.acts} tail={typing || tail === 'top' ? null : tail}
        busy={offer.busy} waiting={offer.waiting} note={offer.note ?? decideNote?.text ?? null} onAct={dropAct} onClose={closeDrop} />
    );
  } else if (ask) {
    const own = {
      more: waiting, tail: typing || tail === 'top' ? null : tail, note: decideNote?.text ?? null,
      act: (a: CardAction) => {
        if (a.type === 'collapse') setUnfolded(false);
        return act(a);
      },
    };
    // Docked, it shows under the subtitle bar.
    if (ask.kind === 'approval') asked = <ConfirmCard key={ask.id} card={ask} {...own} />;
    else {
      askH = ASK_MAX_H.question;
      asked = (
        <QuestionCard key={versionOf(ask.item)} question={ask.item} {...own} onWrite={input.lend} onLeave={input.takeBack} onHold={(held) => setHeldId(held ? ask.id : null)}
          draft={drafts.current.get(versionOf(ask.item))} onDraft={(d) => drafts.current.set(versionOf(ask.item), d)} />
      );
    }
  }
  if (!typing && asked) {
    // It takes the place of what she says.
  } else if (!typing && !docked && said && strip) {
    card = (
      <NoticeStrip key={textKey} {...strip} title={text} one={one} close={say.onClose && <CloseAct onClose={say.onClose} />} timer={timer}>
        {under}
        {notes}
      </NoticeStrip>
    );
  } else if (typing || (!docked && (said || (resting && !collapsed) || extra))) {
    const size = windowed ? 'window' : typing ? 'capsule' : 'bubble';
    const wide = windowed && herRows.some((r) => isLong(r.bar.text));
    if (size !== 'bubble') mode = wide ? 'long' : 'talk';
    const saysNow = windowed || said;
    /** Closed by Esc, the window goes back to 回复 and leaves REST_MS after her last word or sound. */
    const closeInput = () => {
      input.close();
      setRest(rows.length > 0);
      putRows(herRows.filter((r) => r.of === 'line' && !isLive(r.bar) && !(heldForVoice && r.bar.id === bar?.id)));
    };
    card = (
      <Talk
        key="talk"
        size={size}
        wide={wide}
        side={anchor.side}
        tail={tail}
        width={said ? cardWidth : CARD_W}
        name={state?.character?.name ?? t('common:nav.operator')}
        head={head}
        rows={rows}
        current={current}
        thought={thinks}
        onOverflow={() => setOver(current)}
        go={go}
        retryOf={retryOf}
        onRead={(id) => go({ page: 'chat', turn: id })}
        onReply={windowed || (said && (replyTo || say.onClose)) ? answer : null}
        vote={vote}
        onStop={saysNow ? stop : null}
        onClose={windowed || typing || (said && say.onClose) ? closeTalk : null}
        onFiles={takeFiles}
        input={input.open && (
          <BubbleInput open={input.open} inWindow={windowed} state={state} attachment={input.attachment} onDrop={input.drop} onWrite={input.lend} onClose={closeInput} stop={saysNow && stop && <StopAct onStop={stop} />} onEnd={() => {
            stop?.();
            input.close();
            putRows(herRows);
            talk.clear();
          }} onSent={sent} />
        )}
        timer={said ? timer : null}
        speaking={said && line && playing}
        voiced={said && line && (preparing || voice !== undefined)}
        stickerOf={stickerOf}
        hovered={hovered}
        blur={state?.blur === true && !opaque}
        notes={notes}
      />
    );
  }

  // A gap between two things to say (a line closed, the next not yet in) keeps the last card instead of unmounting it.
  const last = useRef<{ card: ReactElement | null; asked: ReactElement | null; mode: Mode | null; askH: number; bubble: boolean; pops?: boolean; over?: boolean } | null>(null);
  const [, setLeft] = useState(0);
  const subtitled = docked && bar && !thinks && !typing && !quiet;
  // The subtitle says her line too, so the bubble does not stay beside it to fade.
  if ((removals.length || subtitled) && last.current?.card?.key === 'talk') last.current = null;
  const leaving = !card && !asked && last.current != null;
  if (card || asked) last.current = { card, asked, mode: card && mode, askH: asked ? askH : 0, bubble: card?.key === 'talk' && mode === 'text' && !asked && !(said && line && playing) };
  // `bubble`: it has the lap that a burst follows, which waits while her voice plays.
  // Only time runs out with a burst; what the user closes just fades. `collapsed` is true at the first render of the way out alone.
  else if (last.current) last.current.pops ??= collapsed && last.current.bubble && !fxCalm();
  const pops = leaving && last.current?.pops === true;
  leavingTalk.current = leaving && !last.current?.over && last.current?.card?.key === 'talk';
  useEffect(() => {
    if (!leaving) return;
    const step = (gone: boolean) => () => {
      if (gone) last.current = null;
      else if (last.current) last.current.over = true;
      leavingTalk.current = false;
      setLeft((n) => n + 1);
    };
    // A burst card is gone by LEAVE_MS, and the talk with it: only its drops fly on.
    const timers = [setTimeout(step(!pops), LEAVE_MS), ...(pops ? [setTimeout(step(true), POP_WAIT_MS + POP_MS)] : [])];
    return () => timers.forEach(clearTimeout);
  }, [leaving, pops]);
  const shown = last.current;
  // A fixed size per mode, the card at its top (at its bottom above her): native resizes the panel only when the mode changes.
  // Only her line alone runs free in the subtitle; a card under it keeps its size.
  const sizing = shown && !(subtitled && shown.mode === 'text') ? panelSize(shown.mode, shown.askH) : undefined;

  return (
    <div ref={rootRef} className={styles.root} style={{ ...sizing, ...bubbleAlpha(state) }} data-mode={(sizing && shown?.mode) ?? undefined} data-surface-root="bubble" data-side={anchor.side}>
      {subtitled && (
        <div ref={subHover.attach} {...subHover.handlers} className={styles.sub}>
          <Subtitle
            bar={bar}
            side={side}
            prev={herRows.filter((r) => r.bar.id !== bar.id && r.bar.text.trim()).at(-1)?.bar.text ?? null}
            name={state?.character?.name ?? ''}
            onOpen={() => input.unfold()}
            go={go}
            retryOf={retryOf}
            acts={<Acts key={bar.id} onReply={answer} vote={vote} onStop={stop} onClose={say?.onClose} />}
            stickerOf={stickerOf}
            timer={line ? timer : null}
            speaking={playing}
            hovered={subHover.hovered}
          />
          {alert(actionError)}
          {stopNote}
          {!ask && !cards.drop && decideLine}
          {voteFailed(bar.id)}
        </div>
      )}
      {shown && (
        <div ref={attach} {...handlers} className={leaving ? styles.leaving : shown.card && shown.asked ? styles.both : undefined} data-pops={pops ? '' : undefined} inert={leaving} aria-hidden={leaving || undefined}>
          {leaving && (pops ? <BubblePop root={hoverRef} waitMs={POP_WAIT_MS} /> : <CardOut root={hoverRef} leaveMs={LEAVE_MS} />)}
          {shown.card}
          {/* Beside the input a press on an approval or a drop's card leaves the keyboard there. */}
          {shown.asked && (
            <div style={{ '--card-max': `${shown.askH}px` } as CSSProperties} onMouseDown={(e) => typing && (cards.drop || ask?.kind === 'approval') && e.preventDefault()}>
              {shown.asked}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
