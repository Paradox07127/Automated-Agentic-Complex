import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { EMPTY_DANCES, type DanceList, type DancesChange, type DancesPlay, type DancesState } from '../../../../protocol/ui-bridge/dances.mts';
import { nameOk, type MmdMedia } from '../../../../protocol/ui-bridge/motion.mts';
import type { MmdEntry } from '../../bridge';
import { commandKey, presses } from '../../bridge/platformText';
import { bridgeFailure, shellReason } from '../../domain/errorText';
import { minSec } from '../../domain/time';
import type { Dances } from '../../features/character/useDances';
import { useHotkeyLabels, useHotkeyNames } from '../../shell/hotkeys';
import { offReason } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, ContextMenu, Empty, Menu, pageKeysOff, SearchField, Skel, type MenuItem } from '../../ui';
import { GameSeg } from '../../ui/game';
import { ShelfGlyph } from './ShelfGlyph';
import { ShelfRow, type RowActs } from './ShelfRow';
import { dropBefore, found, itemsOf, notPlayable, ONLY, sorted, SORTS, type Only, type SortBy } from './shelfRows';
import { ShelfTabs } from './ShelfTabs';
import { useRowWindow } from './useRowWindow';
import { useShelfDrag, type Drag, type Drop } from './useShelfDrag';
import styles from './Shelf.module.css';

export interface ShelfHandle {
  /** Goes to the row of the dance shown, in the whole library when the list open lacks it. */
  find: () => void;
  /** What plays the dance shown from the list open; null when that lacks it, or is the whole library. */
  playOf: () => DancesPlay | null;
  /** The page changed the library: `back` takes that back, as the shelf's own last change is. */
  changed: (back: () => Promise<unknown>) => void;
}

export interface ShelfProps {
  ref?: Ref<ShelfHandle>;
  /** The library; undefined while it is read. */
  entries: MmdEntry[] | undefined;
  /** The library's read failed. */
  unread: boolean;
  /** The current character, for `MmdEntry.failed`. */
  current: string;
  dances: Dances;
  /** The dance on the stage or, while the desktop plays one, that one. */
  shown: string | undefined;
  /** The dance `shown` moves: its row has the bars. */
  playing: boolean;
  /** The desktop plays: a click then only selects. */
  desk: boolean;
  /** Why nothing can be played now; null when it can. */
  playOff: string | null;
  /** Why the library cannot be changed now. */
  editOff: string | null;
  /** The import key beside the search field, and the large one of an empty library. */
  importKey: ReactNode;
  importFirst: ReactNode;
  /** The running import or its result, under the search field. */
  status: ReactNode;
  /** On the page's stage. */
  onPreview(id: string): void;
  /** On the desktop. */
  onPlay(o: DancesPlay): void;
  onOption(id: string, option: Pick<MmdMedia, 'useCamera' | 'footIk'>): void;
  onRename(entry: MmdEntry): void;
  onMedia(entry: MmdEntry): void;
  onRemove(entries: MmdEntry[]): void;
  /** The offsets of one dance, under its row while 偏移和脚部 IK is open. */
  offsets(entry: MmdEntry): ReactNode;
}

const NONE: MmdEntry[] = [];

/** The rows picked: `at` is where the keyboard stands, `pivot` where a Shift range starts. */
interface Picked {
  ids: ReadonlySet<string>;
  at: string;
  pivot: string;
}

const one = (id: string): Picked => ({ ids: new Set([id]), at: id, pivot: id });

/** Dances a menu is open on, and its point. */
interface OpenDances { ids: string[]; x: number; y: number }
type Open = ({ of: 'dances' } & OpenDances) | { of: 'tab'; tab: string; x: number; y: number };

/** The library, 收藏, the user's lists and the queue, one at a time. */
export function Shelf(p: ShelfProps) {
  const { t, i18n } = useTranslation(['mmd', 'common']);
  const { dances, shown, current, playOff, editOff } = p;
  const entries = p.entries ?? NONE;
  const state = dances.state ?? EMPTY_DANCES;
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const [view, setView] = useState('all');
  // A list deleted here or in another window leaves the library in its place.
  const place = view === 'all' || itemsOf(state, view) ? view : 'all';
  const [back, setBack] = useState('all');
  const [naming, setNaming] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sorts, setSorts] = useState<Record<string, SortBy>>({});
  const [onlyPicked, setOnly] = useState<Only>('all');
  // The queue is shown as it plays, without the key that sorts and filters.
  const only = place === 'queue' ? 'all' : onlyPicked;
  const by = sorts[place] ?? (place === 'all' ? 'new' : 'own');
  const [adjusted, setAdjusted] = useState<string | null>(null);
  const [menu, setMenu] = useState<Open | null>(null);
  const [listMenu, setListMenu] = useState<OpenDances | null>(null);

  const byId = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);
  const title = (id: string) => byId.get(id)!.title;
  /** The dances of a place still in the library, in the order chosen for it. */
  const inPlace = (of: string) =>
    sorted(itemsOf(state, of)?.flatMap((id) => byId.get(id) ?? []) ?? entries, sorts[of] ?? (of === 'all' ? 'new' : 'own'), state.played, i18n.language);
  const rows = useMemo(
    () => found(inPlace(place), query).filter((e) => only === 'all' || e.hasCamera === (only === 'camera')),
    [byId, state, place, sorts, query, only, i18n.language],
  );
  const order = useMemo(() => rows.map((e) => e.id), [rows]);
  const movable = place !== 'all' && by === 'own' && only === 'all' && query.trim() === '';

  // Until a row is picked, the dance shown is.
  const [picked, setPicked] = useState<Picked | null>(null);
  const pick = picked ?? { ...one(shown ?? ''), ids: new Set(shown === undefined ? [] : [shown]) };
  const chosen = order.filter((id) => pick.ids.has(id));
  const many = chosen.length > 1;
  const at = order.indexOf(pick.at);

  const name = (of: string) => (of === 'all' || of === 'favorites' || of === 'queue' ? t(`shelf.${of}`) : state.lists.find((l) => l.id === of)!.name);
  const what = (ids: string[]) => (ids.length === 1 ? t('shelf.dance', { title: title(ids[0]!) }) : t('shelf.count', { count: ids.length }));

  const open = (to: string) => {
    if (to === 'queue') setBack(place);
    setView(to);
    setPicked(null);
    setAdjusted(null);
  };

  const undo = useRef<(() => Promise<unknown>) | null>(null);
  const failed = (e: unknown) =>
    toast(t('shelf.saveFailed', { reason: bridgeFailure(e).code === 'plugin_off' ? offReason('dance') : shellReason(e) }), { severity: 'danger' });
  const takeBack = (back: () => Promise<unknown>) => {
    undo.current = null;
    back().catch(failed);
  };
  /** Saves one change and says it with 撤销; `said` gets whether it changed anything. False when it was not saved. */
  const change = async (c: DancesChange, said?: (changed: boolean) => string) => {
    try {
      const undone = await dances.change(c);
      if (undone) undo.current = undone;
      if (said) toast(said(undone !== null), undone ? { action: { label: t('common:actions.undo'), onClick: () => takeBack(undone) } } : {});
      return true;
    } catch (e) {
      failed(e);
      return false;
    }
  };

  const add = (ids: string[], to: string) => {
    const has = itemsOf(state, to) ?? [], fresh = ids.filter((id) => !has.includes(id)), list = name(to);
    void change({ op: 'add', to, ids }, (changed) => (changed ? t('shelf.added', { what: what(fresh.length > 0 ? fresh : ids), list }) : t('shelf.already', { list })));
  };
  const remove = (ids: string[], from: string) => {
    const said = t('shelf.removed', { what: what(ids), list: name(from) });
    return change({ op: 'remove', from, ids }, () => said);
  };
  const favorite = (ids: string[]) => (ids.every((id) => state.favorites.includes(id)) ? void remove(ids, 'favorites') : add(ids, 'favorites'));
  const next = (all: string[]) => {
    const waiting = all.filter((id) => id !== state.now && id !== state.coming);
    if (waiting.length === 0) return toast(t('shelf.playingNow', { what: what(all) }));
    const ids = playable(waiting.map((id) => byId.get(id)!));
    if (ids.length === 0) return toast(notPlayable(byId.get(waiting[0]!)!, current)!, { severity: 'warning' });
    void change({ op: 'next', ids }, () => (ids.length === 1 ? t('shelf.nextUp', { what: what(ids) }) : t('shelf.nextUpMany', { count: ids.length })));
  };
  const create = async (ids: string[]) => {
    const id = crypto.randomUUID();
    if (!(await change({ op: 'create', id, name: t('shelf.newName'), ids }))) return;
    open(id);
    setNaming(id);
  };
  /** Out of the list shown, or out of the library; the row after them is picked then. */
  const takeOut = async (ids: string[]) => {
    if (place === 'all') return editOff == null ? p.onRemove(ids.map((id) => byId.get(id)!)) : void toast(editOff, { severity: 'warning' });
    const held = list.current?.contains(document.activeElement) === true;
    const last = order.findLastIndex((id) => ids.includes(id));
    const beside = order.slice(last).find((id) => !ids.includes(id)) ?? order.findLast((id) => !ids.includes(id));
    if (!(await remove(ids, place))) return;
    follow.current = held;
    setPicked(beside === undefined ? null : one(beside));
  };

  const play = (start: string) => {
    const off = notPlayable(byId.get(start)!, current) ?? playOff;
    if (off != null) return toast(off, { severity: 'warning' });
    p.onPlay(playFrom(start));
  };
  const playFrom = (start: string): DancesPlay => (place === 'queue' ? { start } : { ids: playable(rows), from: place, start });
  const playable = (of: MmdEntry[]) => of.filter((e) => notPlayable(e, current) === null).map((e) => e.id);

  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [place]);
  // A key moves the focus to the row it goes to, once that row is drawn there.
  const follow = useRef(false);
  const rowOf = (id: string) => list.current?.querySelector<HTMLElement>(`[data-dance="${id}"]`);
  useLayoutEffect(() => {
    if (!follow.current) return;
    follow.current = false;
    rowOf(pick.at)?.focus({ preventScroll: true });
    rowOf(pick.at)?.scrollIntoView({ block: 'nearest' });
  }, [rows, picked]);
  const go = (to: Picked) => {
    follow.current = true;
    setPicked(to);
  };
  useImperativeHandle(p.ref, () => ({
    find: () => {
      if (!order.includes(shown!)) {
        setView('all');
        setQuery('');
        setOnly('all');
      }
      go(one(shown!));
    },
    playOf: () => (!order.includes(shown!) ? null : place === 'all' && state.queue.includes(shown!) ? { start: shown! } : playFrom(shown!)),
    changed: (back) => void (undo.current = back),
  }));
  const upTo = (id: string): Picked => {
    const pivot = order.includes(pick.pivot) ? pick.pivot : id, ends = [order.indexOf(pivot), order.indexOf(id)];
    return { ids: new Set(order.slice(Math.min(...ends), Math.max(...ends) + 1)), at: id, pivot };
  };
  const preview = (id: string) => {
    if (!p.desk && notPlayable(byId.get(id)!, current) === null) p.onPreview(id);
  };

  const aim = (d: Drag, under: Element | null, x: number, y: number): Drop | null => {
    const beside = (all: string[], over: string, late: boolean) => {
      const before = dropBefore(all, d.ids, over, late);
      return before === undefined ? null : { before, mark: over, late };
    };
    if (d.kind === 'list') {
      const tab = under?.closest<HTMLElement>('[data-tab]'), over = tab?.dataset.tab;
      if (!tab || !state.lists.some((l) => l.id === over)) return null;
      const r = tab.getBoundingClientRect();
      return beside(state.lists.map((l) => l.id), over!, x > r.left + r.width / 2);
    }
    const on = under?.closest<HTMLElement>('[data-drop]')?.dataset.drop;
    if (on !== undefined) return on === place ? null : { on };
    const row = under?.closest<HTMLElement>('[data-row]')?.querySelector<HTMLElement>('[data-dance]');
    if (!row || !movable) return null;
    const r = row.getBoundingClientRect();
    return beside(order, row.dataset.dance!, y > r.top + r.height / 2);
  };
  const { drag, to, ghost, start } = useShelfDrag({
    scroller,
    aim,
    onDrop: (d, drop) => {
      if ('on' in drop) return drop.on === 'new' ? void create(d.ids) : add(d.ids, drop.on);
      void change(d.kind === 'list' ? { op: 'order', list: d.ids[0]!, before: drop.before } : { op: 'move', in: place, ids: d.ids, before: drop.before });
    },
  });

  const names = useHotkeyNames(), labels = useHotkeyLabels();
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || pageKeysOff(e) || root.current!.closest('[hidden]')) return;
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    const ids = chosen.length > 0 ? chosen : at >= 0 ? [order[at]!] : [];
    const act = (): unknown => {
      if (presses(e, names.hk_dance_favorite) && ids.length > 0) return e.repeat || favorite(ids);
      if (commandKey().down(e)) {
        if (e.shiftKey || e.altKey) return false;
        if (e.key.toLowerCase() === 'a' && order.length > 0) return setPicked({ ids: new Set(order), at: at >= 0 ? pick.at : order[0]!, pivot: order[0]! });
        if (e.key.toLowerCase() === 'z' && undo.current) return takeBack(undo.current);
        return false;
      }
      if (e.ctrlKey || e.metaKey) return false;
      if (e.altKey) {
        if (step === 0 || !movable || ids.length === 0) return false;
        // Past the row above the first of them, or the one below the last.
        const over = step < 0 ? order[order.indexOf(ids[0]!) - 1] : order[order.indexOf(ids.at(-1)!) + 1];
        const before = over === undefined ? undefined : dropBefore(order, ids, over, step > 0);
        if (before === undefined) return;
        follow.current = true;
        return void change({ op: 'move', in: place, ids, before });
      }
      if (step !== 0) {
        const id = order[at < 0 ? 0 : Math.max(0, Math.min(order.length - 1, at + step))];
        if (id === undefined) return false;
        go(e.shiftKey ? upTo(id) : one(id));
        return e.shiftKey || id === order[at] ? undefined : preview(id);
      }
      // A key in focus is pressed by these itself.
      const onKeyItself = e.target instanceof Element && e.target.closest('button, a, [role="slider"]') !== null;
      if (e.key === 'Enter' && !onKeyItself && at >= 0) return play(pick.at);
      if (e.key === 'F2' && at >= 0) return editOff == null ? p.onRename(byId.get(pick.at)!) : toast(editOff, { severity: 'warning' });
      // The dance shown is taken out only when the list has the focus.
      if ((e.key === 'Delete' || e.key === 'Backspace') && ids.length > 0 && ((picked && chosen.length > 0) || list.current!.contains(document.activeElement))) return void takeOut(ids);
      if (e.key === 'Escape' && picked && picked.ids.size > 0) return setPicked({ ...picked, ids: new Set() });
      return false;
    };
    if (act() !== false) e.preventDefault();
  };

  const act = useRef({ onKey, start, chosen, many, pick, upTo, preview, play, favorite, title });
  act.current = { onKey, start, chosen, many, pick, upTo, preview, play, favorite, title };
  const props = useRef(p);
  props.current = p;
  useEffect(() => {
    // Before the window's own keys, which leave alone what a list took.
    const key = (e: KeyboardEvent) => act.current.onKey(e);
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  const rowActs = useRef<RowActs>({
    click: (id, e) => {
      const { chosen, pick, upTo, preview } = act.current;
      if (e.shiftKey) return setPicked(upTo(id));
      if (e.metaKey || e.ctrlKey) {
        const ids = new Set(chosen);
        if (!ids.delete(id)) ids.add(id);
        return setPicked({ ...pick, ids, at: id, pivot: id });
      }
      // The second of a double click.
      if (e.detail > 1) return;
      setPicked(one(id));
      preview(id);
    },
    press: (id, e) =>
      act.current.start(e, () => {
        const { chosen, many, title } = act.current, ids = many && chosen.includes(id) ? chosen : [id];
        return { kind: 'dances', ids, label: ids.length === 1 ? title(id) : t('shelf.count', { count: ids.length }) };
      }),
    play: (id) => act.current.play(id),
    camera: (e) => props.current.onOption(e.id, { useCamera: !e.useCamera }),
    favorite: (id) => act.current.favorite([id]),
    menu: (id, x, y) => {
      const { chosen } = act.current;
      if (!chosen.includes(id)) setPicked(one(id));
      setMenu({ of: 'dances', ids: chosen.includes(id) ? chosen : [id], x, y });
    },
  }).current;

  // An import or a link shows a dance that may be out of sight; the desktop's next one leaves the list where the user has it.
  useEffect(() => {
    if (shown !== undefined && !p.desk) rowOf(shown)?.scrollIntoView({ block: 'nearest' });
  }, [shown, p.entries === undefined]);

  // What a menu is open on may go from another window.
  const here = (m: OpenDances) => m.ids.every((id) => byId.has(id));
  const menuOn = menu && (menu.of === 'tab' ? menu.tab === 'all' || itemsOf(state, menu.tab) : here(menu)) ? menu : null;
  const listMenuOn = listMenu && here(listMenu) ? listMenu : null;
  const listItems = (ids: string[]): MenuItem[] => [
    { kind: 'item', label: t('shelf.favorites'), icon: 'star', onSelect: () => add(ids, 'favorites') },
    ...state.lists.map((l): MenuItem => ({ kind: 'item', label: l.name, icon: 'g-task', onSelect: () => add(ids, l.id) })),
    { kind: 'item', label: t('shelf.toNewList'), icon: 'plus', onSelect: () => void create(ids) },
  ];
  const danceItems = ({ ids, x, y }: OpenDances): MenuItem[] => {
    const first = byId.get(ids[0]!)!, off = notPlayable(first, current) ?? playOff;
    const edit = { disabled: editOff != null, reason: editOff ?? '' };
    const out = place === 'all' ? [] : [{ kind: 'item' as const, label: t('shelf.takeOutOf', { list: name(place) }), icon: 'close' as const, hint: 'Delete', onSelect: () => void takeOut(ids) }];
    const own: MenuItem[] = ids.length > 1 ? [] : [
      { kind: 'sep' },
      { kind: 'item', label: t(first.hasCamera && first.useCamera ? 'shelf.noCamera' : 'shelf.camera'), ...(first.hasCamera ? edit : { disabled: true, reason: t('shelf.hasNoCamera') }),
        onSelect: () => p.onOption(first.id, { useCamera: !first.useCamera }) },
      { kind: 'item', label: t('shelf.adjust'), icon: 'tune', onSelect: () => setAdjusted(adjusted === first.id ? null : first.id) },
      { kind: 'item', label: t('shelf.files'), icon: 'file', ...edit, onSelect: () => p.onMedia(first) },
      { kind: 'item', label: t('shelf.rename'), hint: 'F2', ...edit, onSelect: () => p.onRename(first) },
    ];
    return [
      { kind: 'item', label: t('shelf.play'), icon: 'play', hint: 'Enter', disabled: off != null, reason: off ?? '', onSelect: () => play(first.id) },
      { kind: 'item', label: t('shelf.next'), icon: 'next', onSelect: () => next(ids) },
      ...(place === 'queue' ? [] : [{ kind: 'item' as const, label: t('shelf.toQueue'), icon: 'g-task' as const, onSelect: () => add(ids, 'queue') }]),
      { kind: 'sep' },
      { kind: 'item', label: t('shelf.toListMore'), icon: 'plus', onSelect: () => setListMenu({ ids, x, y }) },
      { kind: 'item', label: t(ids.every((id) => state.favorites.includes(id)) ? 'shelf.unfavorite' : 'shelf.favorite'), icon: 'star', ...(labels.hk_dance_favorite && { hint: labels.hk_dance_favorite }), onSelect: () => favorite(ids) },
      ...out,
      ...own,
      { kind: 'sep' },
      { kind: 'item', label: t('shelf.remove'), icon: 'del', danger: true, ...(place === 'all' && { hint: 'Delete' }), ...edit, onSelect: () => p.onRemove(ids.map((id) => byId.get(id)!)) },
    ];
  };
  const tabItems = (tab: string): MenuItem[] => {
    const all = inPlace(tab), ids = playable(all), off = ids.length === 0 ? t('shelf.nonePlayable') : playOff;
    const i = state.lists.findIndex((l) => l.id === tab), l = state.lists[i];
    const copied = l && t('shelf.copyName', { name: l.name });
    return [
      { kind: 'item', label: t('shelf.play'), icon: 'play', disabled: off != null, reason: off ?? '', onSelect: () => p.onPlay({ ids, from: tab }) },
      ...(all.length > 0 ? [{ kind: 'item' as const, label: t('shelf.toQueue'), icon: 'g-task' as const, onSelect: () => add(all.map((e) => e.id), 'queue') }] : []),
      ...(l ? [
        { kind: 'sep' as const },
        { kind: 'item' as const, label: t('shelf.renameList'), onSelect: () => setNaming(l.id) },
        { kind: 'item' as const, label: t('shelf.copyList'), icon: 'copy' as const, onSelect: () => void change({ op: 'create', id: crypto.randomUUID(), name: nameOk(copied!) ? copied! : l.name, ids: l.items, before: state.lists[i + 1]?.id ?? null }) },
        { kind: 'item' as const, label: t('shelf.deleteList'), icon: 'del' as const, danger: true, onSelect: () => void change({ op: 'delete', list: l.id }, () => t('shelf.deleted', { list: l.name })) },
      ] : []),
    ];
  };

  // A key pressed with the pointer gives the focus up, so that space and the arrows go on to the dance.
  const letGo = (e: ReactMouseEvent) => {
    const el = document.activeElement;
    if (e.detail > 0 && el instanceof HTMLButtonElement && el.ariaExpanded !== 'true' && root.current!.contains(el) && !list.current?.contains(el)) el.blur();
  };

  const sorting = only === 'all' ? t(`shelf.by.${by}`) : t(`shelf.only.${only}`);
  const head = (
    <div className={styles.head}>
      <div className={styles.find} onKeyDown={(e: ReactKeyboardEvent) => {
          const row = e.key === 'ArrowDown' && !e.nativeEvent.isComposing ? (rowOf(pick.at) ?? list.current?.querySelector<HTMLElement>('[data-dance]')) : null;
          if (!row) return;
          e.preventDefault();
          row.focus();
        }}
      >
        <SearchField value={query} label={t('shelf.search')} placeholder={t('shelf.search')} findKey onChange={setQuery} />
      </div>
      <button type="button" className={styles.cap} data-drop="queue" data-over={(to && 'on' in to && to.on === 'queue') || undefined} aria-pressed={place === 'queue'} aria-label={t('shelf.queue')} title={t('shelf.queue')}
        onClick={() => open(place === 'queue' ? back : 'queue')}>
        <ShelfGlyph name="queue" />
        {queueText(state, byId)}
      </button>
      {place !== 'queue' && (
        <span className={styles.sort}>
          <Menu
            label={t('shelf.sort')}
            align="right"
            trigger={{ className: styles.cap!, text: <span title={sorting}>{sorting}</span>, listLabel: t('shelf.sort') }}
            items={[
              ...SORTS.filter((s) => s !== 'own' || place !== 'all').map((s): MenuItem => ({ kind: 'item', label: t(`shelf.by.${s}`), radio: true, checked: s === by, onSelect: () => setSorts({ ...sorts, [place]: s }) })),
              { kind: 'sep' },
              ...ONLY.map((o): MenuItem => ({ kind: 'item', label: t(`shelf.only.${o}`), radio: true, checked: o === only, onSelect: () => setOnly(o) })),
            ]}
          />
        </span>
      )}
      <span className={styles.add}>{p.importKey}</span>
    </div>
  );

  const queued = place === 'queue' ? inPlace('queue') : NONE;
  const liked = t(chosen.every((id) => state.favorites.includes(id)) ? 'shelf.unfavorite' : 'shelf.favorite');
  // A drag needs the names it can be dropped on.
  const bar = drag ? null : many ? (
    <div className={styles.bar}>
      <b>{t('shelf.selected', { count: chosen.length })}</b>
      <button type="button" className={styles.cap} data-short="" title={t('shelf.next')} aria-label={t('shelf.next')} onClick={() => next(chosen)}>
        <ShelfGlyph name="next" />
        <span>{t('shelf.next')}</span>
      </button>
      <Menu label={t('shelf.toList')} align="right" trigger={{ className: styles.cap!, text: t('shelf.toList'), listLabel: t('shelf.toList') }} items={listItems(chosen)} />
      {place !== 'favorites' && (
        <button type="button" className={styles.cap} data-short="" title={liked} aria-label={liked} onClick={() => favorite(chosen)}>
          <ShelfGlyph name="star" />
          <span>{liked}</span>
        </button>
      )}
      {place !== 'all' && (
        <button type="button" className={styles.cap} onClick={() => void takeOut(chosen)}>
          <span>{t('shelf.takeOut')}</span>
        </button>
      )}
      <button type="button" className={styles.cap} aria-label={t('shelf.clearSelection')} title={t('shelf.clearSelection')} onClick={() => setPicked({ ...pick, ids: new Set() })}>
        <ShelfGlyph name="close" />
      </button>
    </div>
  ) : place === 'queue' ? (
    <div className={styles.bar}>
      <b>
        {t('shelf.queue')}
        <small>
          {state.from !== null && <span>{t('shelf.from', { list: name(state.from) })}</span>}
          <span>{t('shelf.count', { count: queued.length })}</span>
          <span>{minSec(queued.reduce((s, e) => s + e.durationS, 0))}</span>
        </small>
      </b>
      {queued.length > 0 && (
        <>
          <button type="button" className={styles.cap} onClick={() => void create(queued.map((e) => e.id))}>
            <ShelfGlyph name="list" />
            <span>{t('shelf.keep')}</span>
          </button>
          <button type="button" className={styles.cap} onClick={() => void change({ op: 'remove', from: 'queue', ids: state.queue }, () => t('shelf.cleared'))}>
            <span>{t('shelf.clear')}</span>
          </button>
        </>
      )}
      <button type="button" className={styles.cap} aria-label={t('shelf.closeQueue')} title={t('shelf.closeQueue')} onClick={() => open(back)}>
        <ShelfGlyph name="close" />
      </button>
    </div>
  ) : null;

  const draw = useRowWindow(list, rows.length, at, order.indexOf(shown ?? ''), adjusted === null ? -1 : order.indexOf(adjusted));
  const row = (i: number) => {
    const e = rows[i]!;
    return (
      <ShelfRow
        key={e.id}
        e={e}
        n={i + 1}
        count={rows.length}
        on={e.id === shown}
        playing={e.id === shown && p.playing}
        selected={pick.ids.has(e.id)}
        tabStop={i === Math.max(0, at)}
        favorite={state.favorites.includes(e.id)}
        why={notPlayable(e, current)}
        playOff={playOff}
        editOff={editOff}
        mark={to && 'mark' in to && to.mark === e.id ? (to.late ? 'after' : 'before') : undefined}
        act={rowActs}
      >
        {adjusted === e.id && (
          <div className={styles.adjust}>
            <div className={styles.ik}>
              <span aria-hidden="true">{t('shelf.footIk')}</span>
              <GameSeg
                label={t('shelf.footIk')}
                width="auto"
                value={e.footIk}
                disabled={editOff != null}
                disabledReason={editOff ?? undefined}
                options={[{ value: 'file', label: t('shelf.ikFile') }, { value: 'off', label: t('shelf.ikNone') }]}
                onChange={(v) => p.onOption(e.id, { footIk: v as MmdEntry['footIk'] })}
              />
            </div>
            {p.offsets(e)}
          </div>
        )}
      </ShelfRow>
    );
  };

  if (p.entries?.length === 0)
    return (
      <div ref={root} className={styles.shelf}>
        {p.status}
        <Empty icon="upload" title={t('shelf.emptyTitle')} desc={t('shelf.emptyDesc')} action={p.importFirst} />
      </div>
    );
  return (
    <div ref={root} className={styles.shelf} data-dragging={drag ? '' : undefined} onClick={letGo}>
      {head}
      {p.status}
      {bar ?? (
        <ShelfTabs
          place={place}
          lists={state.lists}
          count={(tab) => (p.entries === undefined ? null : tab === 'all' ? p.entries.length : dances.state && itemsOf(state, tab)!.filter((id) => byId.has(id)).length)}
          name={name}
          naming={naming}
          to={to}
          onOpen={open}
          onNaming={setNaming}
          onRename={(of, named) => void change({ op: 'rename', list: of, name: named })}
          onMenu={(tab, x, y) => setMenu({ of: 'tab', tab, x, y })}
          onPress={(l: DanceList, e) => start(e, () => ({ kind: 'list', ids: [l.id], label: l.name }))}
          onNew={() => void create([])}
        />
      )}
      <div className={styles.rule} aria-hidden="true" />
      {dances.state === null && dances.error != null && <p className={styles.unread} role="alert">{t('shelf.unread', { reason: shellReason(dances.error) })}</p>}
      <div ref={scroller} className={styles.scroll}>
        {p.entries === undefined ? (
          <Skel rows={8} height={46} still={p.unread} />
        ) : rows.length > 0 ? (
          <ul ref={list} className={styles.list} role="listbox" data-many={many || undefined} aria-multiselectable="true" aria-label={t('shelf.aria')}
            // Where the keyboard stood is not in the rows found: it stands on the one the focus goes to.
            onFocus={(e) => {
              const id = e.target.closest<HTMLElement>('[data-dance]')?.dataset.dance;
              if (at < 0 && id !== undefined) setPicked(one(id));
            }}
          >
            {draw(row)}
          </ul>
        ) : (
          <div className={styles.none} role="status">
            {query.trim() !== '' || only !== 'all' ? t('shelf.noMatch') : place === 'queue' ? t('shelf.queueEmpty') : t('shelf.listEmpty', { list: name(place) })}
            {query.trim() === '' && only === 'all' && <Btn size="sm" onClick={() => open('all')}>{t('shelf.pickFromAll')}</Btn>}
          </div>
        )}
      </div>
      {drag && createPortal(
        <div ref={ghost} className={styles.ghost} aria-hidden="true">
          {drag.label}
        </div>,
        document.body,
      )}
      <ContextMenu theme="dark" label={menuOn?.of === 'tab' ? name(menuOn.tab) : t('shelf.more')} at={menuOn} items={!menuOn ? [] : menuOn.of === 'tab' ? tabItems(menuOn.tab) : danceItems(menuOn)} onClose={() => setMenu(null)} />
      <ContextMenu theme="dark" label={t('shelf.toList')} at={listMenuOn} items={listMenuOn ? listItems(listMenuOn.ids) : []} onClose={() => setListMenu(null)} />
    </div>
  );
}

/** 「第几支 / 共几支」 while the queue plays, else how many it has. */
function queueText({ queue, now }: DancesState, library: ReadonlyMap<string, MmdEntry>): string {
  const ids = queue.filter((id) => library.has(id));
  return now !== null && ids.includes(now) ? `${ids.indexOf(now) + 1} / ${ids.length}` : String(ids.length);
}
