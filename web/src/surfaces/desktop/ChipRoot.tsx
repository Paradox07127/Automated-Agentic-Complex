import { useEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { AvatarStats } from '../../bridge/avatar';
import { bridgeFailure, failureText } from '../../domain/errorText';
import { navRoute } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { MOOD_WORD, MoodMark } from '../../ui/game/MoodMark';
import { StatusMark, type MarkShape } from '../../ui/game/StatusMark';
import { isStackApproval } from '../stack/model';
import { doingOf } from './bubble/doing';
import { liveLabel, quietHeld } from './cmd/actions';
import { runCmdAction } from './cmd/ring/run';
import type { Bar } from './comm/commReducer';
import { useComm } from './comm/useComm';
import { useAnchor } from './hooks/useAnchor';
import { useDeskPage } from './hooks/useDeskPage';
import { useDesktopState } from './hooks/useDesktopState';
import { logInfo } from './hooks/useMountedLog';
import { usePresence } from './hooks/usePresence';
import { useRegions } from './hooks/useRegions';
import { columnOf, readPresence, type AmbientMark, type PrimaryMark } from './tags/presence';
import { useRitual, type Ritual } from './tags/useRitual';
import { TaskTrack } from './TaskTrack';
import styles from './ChipRoot.module.css';

/** A primary mark's hit (its disc is 40 px) and her face's slot. */
const HIT = 48;
/** A state mark, up to four to the row. */
const SMALL = 30;
const GAP = 4;
/** How far the state row reaches past the column's far edge; a capsule reaches less. */
const REACH = 4 * SMALL + 3 * GAP - HIT;
/** The tip's widest line and its gap from what it tells. */
const TIP_W = 240;
const TIP_GAP = 6;
/** Her face, three primary marks and the state row, top down. */
const CHIP_COLUMN = { width: HIT, height: 4 * HIT + SMALL + 4 * GAP };
/** The column at the panel's centre, with room for the row, the capsules and the tips on either side, and for a two-line tip below the row. */
export const CHIP_PANEL = { width: HIT + 2 * (REACH + TIP_GAP + TIP_W), height: CHIP_COLUMN.height + 8 };
/** A screen read lights the eye this long. */
const LOOK_MS = 2000;
/** 气泡透明度 without a setting. */
const BUBBLE_ALPHA = 0.9;

const RITUALS = ['report', 'morning', 'birthday'] as const satisfies readonly MarkShape[];
const isRitual = (k: string | undefined): k is (typeof RITUALS)[number] => RITUALS.includes(k as (typeof RITUALS)[number]);

/** Up to the first 。！？!? or the line's end: the tip of 未读. */
function firstSentence(text: string): string {
  return /^.*?(?:[。！？!?]+|$)/m.exec(text.trim())![0];
}

/** Her main line, as the bubble picks it; an error line counts once the bubble has put it away, and stays until it is seen. */
function useLine(still: boolean): Bar | null {
  const [comm] = useComm(null, still);
  const bar = comm.bars.find((b) => b.kind === 'main') ?? comm.bars[0] ?? null;
  const [failed, setFailed] = useState<Bar | null>(null);
  useEffect(() => {
    if (bar?.phase === 'error') setFailed(bar);
  }, [bar]);
  if (bar && bar.phase !== 'fading') return bar.phase === 'error' ? null : bar;
  return failed;
}

interface Item {
  key: string;
  shape: MarkShape;
  label: string;
  tip: string;
  cap?: string;
  count?: number;
  flash?: boolean;
  onClick?: () => void;
}

/**
 * `stack.html#/chip`, the status column beside her head, its marks the panel's regions: her face on top, then up to three
 * marks for what waits on the user or is unseen (待批准, 出错, 提醒, 未读, a ritual), then a row of up to four for what she is
 * doing (免打扰, which a click ends, 已静音, which opens 角色语音输出, 录音, 思考或执行, 观察桌面, 专注, 后台任务, 显卡负载高, 完成). Unplugged it is the plug alone, which restarts agentd. Each mark's tip
 * goes away from her; the column aligns to her side, and drags the panel (native lets a press without travel click a mark).
 * Hidden while she is docked or her hover buttons are open.
 */
export function ChipRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const still = useDeskPage();

  const anchor = useAnchor();
  const state = useDesktopState();
  const presence = usePresence();
  const view = readPresence(presence);
  const plugins = usePlugins();
  const bar = useLine(still);
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const ritual = useRitual(null, view.ritual);
  const [claimed, setClaimed] = useState<Ritual | null>(null);

  // An approval the bubble shows on its paper card is not marked again; a listening voice card and a screen read are.
  const [asking, setAsking] = useState(0);
  const [listening, setListening] = useState(false);
  const [looked, setLooked] = useState<{ id: string; title: string } | null>(null);
  const lookIds = useRef(new Set<string>());
  useEffect(
    () =>
      getBridge().stack.onCards((p) => {
        setAsking(p.cards.filter((c) => isStackApproval(c) && !c.collapsed && !c.outcome).length);
        setListening(p.cards.some((c) => c.kind === 'notice' && c.variant === 'voice' && c.phase === 'listening'));
        const look = p.cards.flatMap((c) => (c.kind === 'notice' && c.variant === 'look' && !lookIds.current.has(c.id) ? [{ id: c.id, title: c.title }] : []))[0];
        if (look) {
          lookIds.current.add(look.id);
          setLooked(look);
        }
      }, () => {}),
    [],
  );
  useEffect(() => {
    if (!looked) return;
    const t = setTimeout(() => setLooked(null), LOOK_MS);
    return () => clearTimeout(t);
  }, [looked]);
  const [gpuLoad, setGpuLoad] = useState<AvatarStats['gpuLoad']>(null);
  useEffect(() => getBridge().avatar.onStats((s) => setGpuLoad(s.gpuLoad)), []);

  // agentd's clock: its time at the snapshot, plus the local time since it arrived.
  const received = useMemo(() => Date.now(), [presence]);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const now = view.sampledAt != null ? view.sampledAt * 1000 + Date.now() - received : Date.now();
  const held = quietHeld(state, now);
  const unclaimed = ritual && !(claimed?.kind === ritual.kind && claimed.since === ritual.since) ? ritual : null;
  const live = state?.live;
  const collaboration = live?.on && !state?.hidden ? (live.pending ? 'review' : 'active') : undefined;
  const column = columnOf(presence, bar, now, { collaboration, seen, unread: state?.unread?.count ?? 0, asking, listening, looked: looked != null, ritual: unclaimed, gpuLoad, quiet: held.quiet || held.meeting || held.paused });
  const until = column.until;
  useEffect(() => {
    if (until == null || still) return;
    const t = setTimeout(tick, Math.max(0, until - now));
    return () => clearTimeout(t);
  }, [until, now, still]);

  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useEffect(() => logInfo(`mounted chip ${window.location.hash || '#/'}`), []);
  useEffect(() => getBridge().window.setContentSize(CHIP_PANEL), []);

  // A non-key panel gets no mouse events, so native's pointer is hit-tested on the marks too.
  const [mouse, setMouse] = useState<string | null>(null);
  const [pointer, setPointer] = useState<string | null>(null);
  useEffect(
    () =>
      getBridge().window.onPointer((p) => {
        const marks = [...(rootRef.current?.querySelectorAll<HTMLElement>('[data-item]') ?? [])];
        const hit = p.inside
          ? marks.find((el) => {
              const r = el.getBoundingClientRect();
              return p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
            })
          : undefined;
        setPointer(hit?.dataset.item ?? null);
      }),
    [],
  );
  const hover = (key: string) => ({ 'data-item': key, onMouseEnter: () => setMouse(key), onMouseLeave: () => setMouse((m) => (m === key ? null : m)) });

  const bridge = getBridge();
  const doing = doingOf(presence).text;
  const failReason = (e: unknown) => {
    const f = bridgeFailure(e);
    return f.code === 'plugin_off' ? t('quickInput.pluginOff') : failureText({ status: 0, ...f }).text;
  };
  const failNotice = (e: unknown) => bridge.desktop.notice(t('chip.actionFailed', { reason: failReason(e) }));
  const openPanel = () => void bridge.desktop.action('collaborate', 'focus').catch(failNotice);
  const liveTip = live ? liveLabel(live) : t('live.waiting');
  const primary = (m: PrimaryMark): Item => {
    const openStack = () => void bridge.desktop.action('openStack').catch(failNotice);
    switch (m.kind) {
      case 'offline':
        return {
          key: m.kind, shape: 'plug', label: t('common:status.notConnected'), cap: t('chip.offlineCap'), tip: t('chip.offlineTip'),
          onClick: () => void bridge.supervisor.restart('agentd').catch((e: unknown) => bridge.desktop.notice(t('chip.restartFailed', { reason: failReason(e) }))),
        };
      case 'review':
        return { key: m.kind, shape: 'waiting', label: liveTip, tip: liveTip, cap: t(live?.phase === 'manual' ? 'live.manual' : 'live.review'), onClick: openPanel };
      case 'waiting':
        return { key: m.kind, shape: 'waiting', label: t('chip.waiting', { count: m.count }), tip: t('chip.waiting', { count: m.count }), cap: t('chip.waitingCap', { count: m.count }), onClick: openStack };
      case 'error':
        return {
          key: m.kind, shape: 'error', label: t('common:status.error'), tip: t('common:status.error'), cap: t('common:status.error'),
          onClick: () => {
            setSeen((s) => new Set([...s, ...m.errors]));
            openStack();
          },
        };
      case 'reminder':
        return { key: m.kind, shape: 'reminder', label: t('chip.reminders', { count: m.count }), tip: t('chip.reminders', { count: m.count }), count: m.count, onClick: openStack };
      case 'unread':
        return {
          key: m.kind, shape: 'unread', label: t('chip.unread', { count: m.count }), tip: state?.unread ? firstSentence(state.unread.text) : t('chip.unread', { count: m.count }),
          count: m.count, onClick: () => void bridge.desktop.action('openUnread').catch(failNotice),
        };
      case 'ritual': {
        const kind = m.ritual ?? undefined;
        const r = isRitual(kind) ? { shape: kind, label: t(`chip.ritual.${kind}`) } : { shape: 'report' as const, label: t('chip.ritual.other') };
        const at = unclaimed;
        return { key: m.kind, shape: r.shape, label: r.label, tip: r.label, onClick: () => void bridge.desktop.action('claimRitual').then(() => setClaimed(at), failNotice) };
      }
    }
  };
  const ambient = (m: AmbientMark): Item => {
    const tasks = () => bridge.window.openMain('/tasks');
    switch (m.kind) {
      case 'quiet': {
        const label = held.quiet ? t('chip.quiet') : held.meeting ? t('chip.meeting') : t('chip.observePaused');
        const tip = held.quiet ? t('chip.quietTip') : held.meeting ? t('chip.meetingTip') : t('chip.observePausedTip');
        return {
          key: m.kind, shape: 'quiet', label, tip,
          onClick: () => void runCmdAction({ id: 'quietEnd', label: t('ring.quietEnd') }, { bridge, state, now: Date.now }).then((o) => o.kind === 'receipt' && bridge.desktop.notice(o.text)),
        };
      }
      case 'collaboration': {
        const shape = !live?.receiving ? 'working' : live.phase === 'listening' ? 'listening'
          : live.phase === 'sharing' ? 'watching' : 'working';
        return { key: m.kind, shape, label: liveTip, tip: liveTip, onClick: openPanel };
      }
      case 'muted':
        return {
          key: m.kind, shape: 'muted', label: t('chip.muted'), tip: t('chip.mutedTip'),
          onClick: () => bridge.window.openMain(navRoute({ page: 'settings', group: 'perm', item: 'mute' })),
        };
      case 'listening':
        return { key: m.kind, shape: 'listening', label: t('common:status.recording'), tip: t('common:status.recording') };
      case 'working': {
        const label = bar?.phase === 'thinking' || view.role?.state === 'thinking' ? t('common:status.thinking') : t('common:status.working');
        return { key: m.kind, shape: 'working', label, tip: doing, onClick: tasks };
      }
      case 'watching':
        return { key: m.kind, shape: 'watching', label: t('chip.watching'), tip: looked?.title ?? t('chip.watching'), flash: looked != null };
      case 'focus':
        return { key: m.kind, shape: 'focus', label: t('chip.focus', { minutes: m.count }), tip: t('chip.focus', { minutes: m.count }), count: m.count };
      case 'background':
        return { key: m.kind, shape: 'background', label: t('chip.background', { count: m.count }), tip: t('chip.background', { count: m.count }), count: m.count };
      case 'load':
        return { key: m.kind, shape: 'load', label: t('chip.load'), tip: gpuLoad === 'settings' ? t('chip.loadSettings') : t('chip.loadBackground') };
      case 'done':
        return { key: m.kind, shape: 'done', label: t('common:status.completed'), tip: t('common:status.completed'), onClick: tasks };
    }
  };

  const shown = !anchor?.docked && !state?.dock.open;
  // The tips go away from her; the column keeps to her side.
  const tipSide = (anchor?.toHead?.dx ?? 0) > 0 ? 'left' : 'right';
  const mirror = tipSide === 'left';
  const primaries = column.primary.map(primary);
  const ambients = column.ambient.map(ambient);
  const mood = column.mood;
  // A mark clicked away under the mouse gets no mouseleave: a key no longer drawn is no hover.
  const drawn = [...(mood ? ['mood'] : []), ...primaries.map((i) => i.key), ...ambients.map((i) => i.key)];
  const hovered = (mouse != null && drawn.includes(mouse) ? mouse : null) ?? pointer;
  const moodTip = mood ? (mood === 'busy' ? t('chip.moodDoing', { mood: MOOD_WORD.busy, doing }) : MOOD_WORD[mood]) : '';
  const tipOf = (items: Item[]) => {
    const it = items.find((i) => i.key === hovered);
    return it ? <div className={styles.tip} data-chip-tip="" role="tooltip">{it.tip}</div> : null;
  };
  const mark = (it: Item, small: boolean) => (
    <StatusMark shape={it.shape} label={it.label} cap={it.cap} count={it.count} flash={it.flash} mirror={mirror} onClick={it.onClick} small={small} />
  );

  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-surface-root="chip"
      data-tip={tipSide}
      style={{ width: CHIP_PANEL.width, height: CHIP_PANEL.height, '--bubble-a': String(state?.bubbleOpacity ?? BUBBLE_ALPHA) } as CSSProperties}
    >
      {shown && (
        // As tall as its marks: the drag region takes no clicks below them.
        <div className={styles.col} style={{ width: CHIP_COLUMN.width }} data-drag="" data-theme="dark">
          {mood && (
            <div className={styles.slot}>
              <span className={styles.face} data-region="" {...hover('mood')}>
                <MoodMark mood={mood} label={moodTip} />
              </span>
              {hovered === 'mood' && <div className={styles.tip} data-chip-tip="" role="tooltip">{moodTip}</div>}
            </div>
          )}
          {primaries.map((it) => (
            <div key={it.key} className={styles.slot}>
              <span className={styles.hit} data-region="" {...hover(it.key)}>
                {mark(it, false)}
              </span>
              {tipOf([it])}
            </div>
          ))}
          {ambients.length > 0 && (
            <div className={styles.row}>
              {ambients.map((it) => (
                <span key={it.key} className={styles.hit} data-region="" {...hover(it.key)}>
                  {mark(it, true)}
                </span>
              ))}
              {tipOf(ambients)}
            </div>
          )}
        </div>
      )}
      {shown && <TaskTrack view={view} on={plugins.personal_agent} />}
    </div>
  );
}
