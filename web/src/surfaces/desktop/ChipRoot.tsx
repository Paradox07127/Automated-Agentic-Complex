import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CHIP_COLUMN, CHIP_PANEL, watchedName } from '../../../../protocol/ui-bridge/desktop.mts';
import { getBridge, type DesktopAnchor, type DesktopState } from '../../bridge';
import { extendFocus, takeBack } from '../../bridge/agentd';
import type { StackPayload } from '../../bridge/protocol';
import { watchStack } from '../../bridge/stackWatch';
import { useBackendRecovering } from '../../data/runtimeSnapshot';
import { navRoute } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import { StatusMark, type MarkShape } from '../../ui/game/StatusMark';
import { isAskCard } from '../../features/approval';
import { bubbleAlpha } from './bubble/alpha';
import { newestNotice } from './bubble/useBubbleCards';
import { liveLabel } from './cmd/actions';
import type { Bar } from './comm/commReducer';
import { useComm } from './comm/useComm';
import { useAnchor } from './hooks/useAnchor';
import { useBrief } from '../../ui/useBrief';
import { useDeskPage } from './hooks/useDeskPage';
import { useDesktopState } from './hooks/useDesktopState';
import { useMountedLog } from './hooks/useMountedLog';
import { usePresence } from './hooks/usePresence';
import { useRegions } from './hooks/useRegions';
import { reasonOrOff } from './reason';
import { MoodMark, moodWord } from './tags/MoodMark';
import { ACTIVE, columnOf, count, type Doing, doingOf, focusLine, type PrimaryMark, sessionTarget, toolWord, uncarded } from './tags/presence';
import { taskLines, usePlans } from './tags/usePlans';
import styles from './ChipRoot.module.css';

/** A screen read lights the eye this long, and a glance shows it at least so long. */
const LOOK_MS = 2000;
/** How long what goes on takes to fade out after the pointer (.wide). */
const OUT_MS = 150;
/** What a press on the focus session's mark adds to its round or break. */
const ADD_MINUTES = 5;

/** Up to the first 。！？!? or the line's end: the tip of 未读. */
function firstSentence(text: string): string {
  return /^.*?(?:[。！？!?]+|$)/m.exec(text.trim())![0];
}

/** What the column takes from its anchor: whether she is docked, and where its tips go. The tips go away from her; the
 *  column keeps to her side. */
const placeOf = (a: DesktopAnchor | null) => ({ docked: a?.docked ?? null, tipSide: (a?.toHead?.dx ?? 0) > 0 ? ('left' as const) : ('right' as const) });

/** What the column reads of the desktop state. */
const chipState = (s: DesktopState | null) =>
  s && {
    over: s.dock.over === true, hidden: s.hidden, gpuLoad: s.gpuLoad, live: s.live, watch: s.watch?.watch, unread: s.unread, bubbleOpacity: s.bubbleOpacity,
    quiet: s.quiet, waiting: s.waiting, performing: s.performing, showPresence: s.showPresence,
    downloads: s.downloads ?? 0, speaking: Object.values(s.playback ?? {}).includes('playing'),
    heard: s.showBubble !== false && !s.performing,
  };

/** Her main line, as the bubble picks it; an error line counts once the bubble has put it away, and stays until it is seen or a later line of hers works. */
function useLine(still: boolean): Bar | null {
  const [comm] = useComm(still);
  const bar = comm.bars.find((b) => b.kind === 'main') ?? comm.bars[0] ?? null;
  const [failed, setFailed] = useState<Bar | null>(null);
  useEffect(() => {
    if (bar?.phase === 'error') setFailed(bar);
    else if (bar?.kind === 'main' && bar.phase !== 'thinking' && bar.phase !== 'fading') setFailed(null);
  }, [bar]);
  if (bar && bar.phase !== 'fading') return bar.phase === 'error' ? null : bar;
  return failed;
}

/** Moves a tip up as far as it would end below the panel, which draws nothing outside itself. */
const keepIn = (tip: HTMLElement | null) => {
  if (!tip) return;
  tip.style.marginTop = '';
  const over = tip.getBoundingClientRect().bottom - tip.closest('[data-surface-root]')!.getBoundingClientRect().bottom;
  if (over > 0) tip.style.marginTop = `${-over}px`;
};

interface Item {
  key: string;
  shape: MarkShape;
  label: string;
  /** A line each. */
  tip: string[];
  cap?: string;
  /** What a press does, on the capsule while the pointer is over the mark. */
  does?: string;
  count?: number;
  flash?: boolean;
  work?: boolean;
  onClick?: () => void;
}

/** `stack.html#/chip`, the status column beside her head; its marks are the panel's regions, and native lets a press without travel click one. */
export function ChipRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const still = useDeskPage();

  const anchor = useAnchor(placeOf);
  const state = useDesktopState(chipState);
  const presence = usePresence();
  const recovering = useBackendRecovering(presence?.offline === true);
  const plugins = usePlugins();
  const plans = usePlans(plugins.personal_agent);
  const bar = useLine(still);
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());

  // An approval or a reminder the bubble shows on its card is not marked again; a listening voice card and a screen read are.
  const [cards, setCards] = useState<StackPayload['cards']>([]);
  const [listening, setListening] = useState(false);
  const [looked, setLooked] = useBrief<{ id: string; title: string }>(LOOK_MS);
  const [glanced, setGlanced] = useBrief<object>(LOOK_MS);
  const observing = presence?.role?.body.activity === 'observe';
  useEffect(() => {
    if (observing) setGlanced({});
  }, [observing]);
  const lookIds = useRef(new Set<string>());
  useEffect(
    () =>
      watchStack((p) => {
        setCards(p.cards);
        setListening(p.cards.some((c) => c.kind === 'notice' && c.variant === 'voice' && c.phase === 'listening'));
        const looks = p.cards.flatMap((c) => (c.kind === 'notice' && c.variant === 'look' ? [{ id: c.id, title: c.title }] : []));
        const look = looks.find((l) => !lookIds.current.has(l.id));
        lookIds.current = new Set(looks.map((l) => l.id));
        if (look) setLooked(look);
      }),
    [],
  );
  const asks = cards.filter(isAskCard);
  const asking = asks.filter((c) => !c.collapsed).length;
  const told = new Set(asking > 0 || newestNotice(cards, 'drop') ? [] : Object.keys(newestNotice(cards, 'reminder')?.timed_revisions ?? {}));
  const shown = !anchor.docked && !state?.performing;
  // What goes on shows while the pointer is on her, and leaves after it.
  const over = state?.over === true;
  const [wide, setWide] = useState(over);
  if (over && !wide) setWide(true);
  useEffect(() => {
    if (over) return;
    const timer = setTimeout(() => setWide(false), OUT_MS);
    return () => clearTimeout(timer);
  }, [over]);
  // No push comes as the minutes of a focus session go by.
  const counting = wide && presence?.focus != null;
  const [, setTicks] = useState(0);
  useEffect(() => {
    if (!counting) return;
    const timer = setInterval(() => setTicks((n) => n + 1), 10_000);
    return () => clearInterval(timer);
  }, [counting]);
  const gpuLoad = state?.gpuLoad ?? null;

  // agentd's clock: its time at the snapshot, plus the local time since it arrived.
  const received = useMemo(() => Date.now(), [presence]);
  const now = Date.now() + (presence?.sampled_at != null ? presence.sampled_at * 1000 - received : 0);
  const live = state?.live;
  const collaboration = live?.on && !state?.hidden ? (live.pending ? 'review' : 'active') : undefined;
  // 有事才显示 has her face come and go with what goes on.
  const auto = state?.showPresence === 'auto';
  const column = columnOf(presence, bar, now, { collaboration, watch: !!state?.watch, seen, unread: state?.unread?.count ?? 0, waiting: state?.waiting ?? 0, asking, told, listening,
    eye: looked ? 'read' : glanced && 'glance', speaking: state?.speaking === true, heard: state?.heard === true, downloads: state?.downloads ?? 0, all: wide });
  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useMountedLog('chip');
  useEffect(() => getBridge().window.setContentSize(CHIP_PANEL), []);

  // A non-key panel gets no mouse events, so native's pointer is hit-tested on the marks too.
  const [mouse, setMouse] = useState<string | null>(null);
  const [pointer, setPointer] = useState<string | null>(null);
  useEffect(() => {
    let over: string | null = null;
    return getBridge().window.onPointer((p) => {
      if (!p.inside && over == null) return;
      const marks = p.inside ? [...(rootRef.current?.querySelectorAll<HTMLElement>('[data-item]') ?? [])] : [];
      const hit = marks.find((el) => {
        const r = el.getBoundingClientRect();
        return p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
      });
      over = hit?.dataset.item ?? null;
      setPointer(over);
    });
  }, []);
  const hover = (key: string) => ({ 'data-item': key, onMouseEnter: () => setMouse(key), onMouseLeave: () => setMouse((m) => (m === key ? null : m)) });

  const bridge = getBridge();
  const failNotice = (e: unknown) => bridge.desktop.notice(t('chip.actionFailed', { reason: reasonOrOff(e) }));
  const openPanel = () => void bridge.desktop.action('collaborate', 'focus').catch(failNotice);
  const liveTip = live ? liveLabel(live) : t('live.waiting');
  const openWork = (kind: 'pending' | 'reminders') => bridge.window.openMain(navRoute(resolveWorkRoute(plugins, { kind })));
  /** A folded approval or question unfolds in her bubble; what has no card opens where it can be answered. */
  const openWaiting = () => {
    const session = uncarded(presence, cards)[0];
    if (asking < asks.length) void bridge.desktop.action('openStack').catch(failNotice);
    else if (session && count(presence, 'questions') === 0) void bridge.open.jumpToSession(session.id).then(
      (note) => { if (note) bridge.desktop.notice(note); },
      (e) => {
        failNotice(e);
        bridge.window.openMain(navRoute(sessionTarget(session.id)));
      },
    );
    else openWork('pending');
  };
  const primary = (m: PrimaryMark): Item => {
    switch (m.kind) {
      case 'offline':
        return {
          key: m.kind, shape: 'plug', label: t('common:status.notConnected'), cap: t('chip.offlineCap'), tip: [t(recovering ? 'common:status.backendRecovering' : 'chip.offlineTip')],
          ...(!recovering && { onClick: () => bridge.window.openMain(navRoute({ page: 'diag', item: 'agentd' })) }),
        };
      case 'waiting':
        // The collaboration's step first: it holds up the user's own work.
        if (collaboration === 'review') return { key: m.kind, shape: 'waiting', label: liveTip, tip: [liveTip], cap: t('live.review'), count: m.count, onClick: openPanel };
        return { key: m.kind, shape: 'waiting', label: t('chip.waiting', { count: m.count }), tip: [t('chip.waiting', { count: m.count })], count: m.count, onClick: openWaiting };
      case 'error': {
        const { key, why, to } = m.errors[0]!;
        return {
          key: m.kind, shape: 'error', label: t('common:status.error'), tip: [why], cap: t('common:status.error'),
          onClick: () => {
            setSeen((s) => new Set([...s, key]));
            bridge.window.openMain(navRoute(to));
          },
        };
      }
      case 'reminder':
        return { key: m.kind, shape: 'reminder', label: t('chip.reminders', { count: m.count }), tip: [t('chip.reminders', { count: m.count })], count: m.count, onClick: () => openWork('reminders') };
      case 'unread':
        return {
          key: m.kind, shape: 'unread', label: t('chip.unread', { count: m.count }), tip: [state?.unread ? firstSentence(state.unread.text) : t('chip.unread', { count: m.count })],
          count: m.count, onClick: () => void bridge.desktop.action('openUnread').catch(failNotice),
        };
    }
  };
  const sign = (kind: (typeof column.signs)[number]): Item => {
    switch (kind) {
      case 'pilot': {
        const label = t('chip.pilot', { name: presence!.pilot! });
        return { key: kind, shape: 'pilot', label, tip: [label], does: t('chip.takeBack'), onClick: () => void takeBack().catch(failNotice) };
      }
      case 'collaboration': {
        const shape = !live?.receiving ? 'working' : live.phase === 'listening' ? 'listening'
          : live.phase === 'sharing' ? 'watching' : 'working';
        return { key: kind, shape, label: liveTip, tip: [liveTip], onClick: openPanel };
      }
      case 'watch': {
        const { window, paused } = state!.watch!;
        const label = t(paused ? 'chip.watchPaused' : 'chip.watch', { window: watchedName(window) });
        return { key: kind, shape: 'film', label, tip: [label], onClick: () => bridge.window.openMain(navRoute({ page: 'features', item: 'watchWindow' })) };
      }
      case 'listening':
        return { key: kind, shape: 'listening', label: t('common:status.recording'), tip: [t('common:status.recording')] };
    }
  };

  const tipSide = anchor.tipSide;
  const mirror = tipSide === 'left';
  const primaries = column.primary.map(primary);
  const mood = auto && !wide ? null : column.mood;
  const role = presence?.role, background = role?.background ?? [];
  const agent = plugins.personal_agent;
  // Her own run's plan, else the first background task.
  const own = agent && role?.run_id && ACTIVE.has(role.state) ? plans[role.run_id] : undefined;
  const behind = agent && !own ? background[0] : undefined;
  const openTasks = own || behind ? () => bridge.window.openMain(navRoute({ page: 'tasks' })) : undefined;
  const isLine = (line: string | false | null | undefined) => typeof line === 'string';
  const going = (d: Doing): Item => {
    if (d.key === 'focus') {
      return { key: d.key, shape: d.shape!, label: d.label, tip: [d.label], does: t('chip.focusAdd', { minutes: ADD_MINUTES }), onClick: () => void extendFocus(ADD_MINUTES).catch(failNotice) };
    }
    const lines = d.key === 'run' && own ? taskLines(null, own)
      : d.key === 'jobs' && agent ? background.map((b) => [...taskLines(b.title, plans[b.run_id]), b.tool && toolWord(b.tool)].filter(isLine).join(' │ ')).filter((line) => line !== '')
      : d.more ?? [];
    // A vision task that runs has the same key and no receipt.
    const receipt = d.key === 'look' ? looked : null;
    return {
      key: d.key, shape: d.shape!, label: d.label, tip: [receipt?.title ?? d.label, ...lines.filter(isLine)], work: d.work,
      flash: receipt !== null, onClick: d.to ? () => bridge.window.openMain(navRoute(d.to!)) : d.key === 'run' && own || d.key === 'jobs' && agent ? openTasks : undefined,
    };
  };
  const doing = column.doing.map(going), last = doing.at(-1);
  if (last && column.folded.length > 0) {
    last.cap = `+${column.folded.length}`;
    last.tip = [...last.tip, ...column.folded.map((d) => d.label)];
  }
  const items = [...primaries, ...column.signs.map(sign), ...column.eyes.map(going)];
  // A mark clicked away under the mouse gets no mouseleave: a key no longer drawn is no hover.
  const drawn = [...(mood ? ['mood'] : []), ...[...items, ...doing].map((i) => i.key)];
  if (mouse != null && !drawn.includes(mouse)) setMouse(null);
  const hovered = mouse ?? pointer;
  const why = mood && mood === presence?.role?.body.mood ? presence.role.body.mood_why : null;
  const about = mood === 'busy' ? doingOf(presence).label : why && t(`chip.moodWhy.${why}`);
  // Her face tells her mood and what brought it about, or that she works, and her states that hold no icon.
  const moodTip = mood ? [
    about ? t('chip.moodDoing', { mood: moodWord(mood), doing: about }) : moodWord(mood),
    ...(own ? taskLines(null, own) : []),
    state?.quiet && t('chip.quiet'),
    presence?.voice?.muted && t('chip.muted'),
    focusLine(presence, now),
    background.length > 0 && t('chip.background', { count: background.length }),
    ...(behind ? taskLines(behind.title, plans[behind.run_id]) : []),
    gpuLoad && t(gpuLoad === 'settings' ? 'chip.loadSettings' : 'chip.loadBackground'),
  ].filter(isLine) : [];

  const face = mood && (
    <div key="mood" className={styles.slot}>
      <span className={styles.face} data-region="" {...hover('mood')}>
        <MoodMark mood={mood} label={moodTip.join('\n')} onClick={openTasks} />
      </span>
      {hovered === 'mood' && <div ref={(tip) => keepIn(tip)} className={styles.tip} data-down="" role="tooltip">{moodTip.map((line, i) => <div key={i}>{line}</div>)}</div>}
    </div>
  );
  const slot = (it: Item) => (
    <div key={it.key} className={styles.slot}>
      <span className={styles.hit} data-region="" {...hover(it.key)}>
        <StatusMark shape={it.shape} label={it.does ? `${it.label}\n${it.does}` : it.label} cap={hovered === it.key && it.does || it.cap} count={it.count} flash={it.flash} work={it.work} mirror={mirror} onClick={it.onClick} />
      </span>
      {hovered === it.key && (
        // Not `ref={keepIn}`: a new function has each draw place it again.
        <div ref={(tip) => keepIn(tip)} className={styles.tip} data-down={it.tip.length > 1 || it.shape === 'error' ? '' : undefined} role="tooltip">
          {it.tip.map((line, i) => <div key={i} data-whole={it.shape === 'error' ? '' : undefined}>{line}</div>)}
        </div>
      )}
    </div>
  );

  const [top, ...below] = [...(face && !auto ? [face] : []), ...items.map(slot)];

  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-surface-root="chip"
      data-tip={tipSide}
      style={{ width: CHIP_PANEL.width, height: CHIP_PANEL.height, ...bubbleAlpha(state) }}
    >
      {shown && (
        // As tall as its marks: the drag region takes no clicks below them.
        <div className={styles.col} style={{ width: CHIP_COLUMN.width }} data-drag="" data-glass="" data-theme="dark">
          {/* What comes with the pointer stands out from the top mark: no mark moves, and her hover buttons below keep their room. */}
          <div className={styles.row} data-wide={wide || undefined}>
            {top}
            {wide && (
              <div className={styles.wide} inert={!over} aria-hidden={!over || undefined}>
                {auto && face}
                {doing.map(slot)}
              </div>
            )}
          </div>
          {below}
        </div>
      )}
    </div>
  );
}
