import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { DANCE_LOOPS, type DancesChange } from '../../../../protocol/ui-bridge/dances.mts';
import { getBridge, type MmdEntry } from '../../bridge';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { minSec } from '../../domain/time';
import { motionImportReason } from '../../features/character/labels';
import { useDances } from '../../features/character/useDances';
import { Icon, SearchField } from '../../ui';
import { useAway } from '../../ui/popup';
import { useBrief } from '../../ui/useBrief';
import { reasonText } from './reason';
import styles from './DancePanel.module.css';

/** A note with a way back stays as long as the main window's. */
const NOTE_MS = 6000;
const EDGE = 8;

interface Item {
  label: string;
  onPick: () => void;
  checked?: boolean;
  /** Why it cannot be picked. */
  off?: string | null;
}

/** Where a menu hangs: its corner at a pointer, or its right end under a key. */
interface Anchor { x: number; y: number; right: boolean }

const anchorOf = (e: MouseEvent<HTMLElement>): Anchor => {
  if (e.type === 'contextmenu') return { x: e.clientX, y: e.clientY, right: false };
  const key = e.currentTarget.getBoundingClientRect();
  return { x: key.right, y: key.bottom + 4, right: true };
};

/** A menu within the panel, whose place alone takes the pointer: one at the end of the body, as Menu's, would reach past it. */
function PanelMenu({ label, items, at, opener, onClose }: { label: string; items: Item[]; at: Anchor; opener: RefObject<HTMLElement | null>; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useAway(true, onClose, [ref, opener], opener);
  useLayoutEffect(() => {
    const menu = ref.current!, room = menu.offsetParent?.getBoundingClientRect();
    if (!room) return;
    const x = at.x - room.left - (at.right ? menu.offsetWidth : 0), y = at.y - room.top;
    menu.style.left = `${Math.max(EDGE, Math.min(x, room.width - EDGE - menu.offsetWidth))}px`;
    menu.style.top = `${Math.max(EDGE, Math.min(y, room.height - EDGE - menu.offsetHeight))}px`;
  }, [at, items]);
  return (
    <div ref={ref} role="menu" aria-label={label} className={styles.menu}>
      {items.map(({ label: name, onPick, checked, off }) => (
        <button key={name} type="button" role={checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={checked} aria-disabled={off != null || undefined} title={name} onClick={() => off == null && onPick()}>
          <span>{name}</span>
          {off != null && <small>{off}</small>}
          {checked && <Icon name="check" size={14} />}
        </button>
      ))}
    </div>
  );
}

/** The queue, the library, 收藏 and the user's lists over the strip, one at a time. `now` is the dance on the desktop. */
export const DancePanel = memo(function DancePanel({ now, paused }: { now: string; paused: boolean }) {
  const { t } = useTranslation(['surfaces', 'common']);
  const { dances, mmd, window: shell } = getBridge();
  const { state: shelf, error, change } = useDances(true);
  const current = useRuntimeSnapshot()?.character.current ?? '';
  const [library, setLibrary] = useState<MmdEntry[] | null>(null);
  const [unread, setUnread] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [note, tell] = useBrief<{ text: string; undo?: (() => Promise<unknown>) | null }>(NOTE_MS);
  const [menu, setMenu] = useState<{ of: 'loop' | 'dance' | 'lists'; dance?: MmdEntry; at: Anchor } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const read = () => void mmd.list().then((r) => (r.ok ? setLibrary(r.entries) : setUnread(motionImportReason(r.reason, r.detail))), (e: unknown) => setUnread(reasonText(e)));
  useEffect(read, [shelf?.library ?? 0]);
  // The queue first, unless there is none; it stays when a dance picked elsewhere makes one.
  if (picked === null && shelf) setPicked(shelf.queue.length > 0 ? 'queue' : 'all');

  const byId = useMemo(() => new Map(library?.map((e) => [e.id, e])), [library]);
  // An import fills a list while the panel is open. The ids of deleted dances stay in the lists: each is asked for once.
  const met = useRef(new Set<string>());
  const strange = !library || !shelf ? [] : [...shelf.queue, ...shelf.favorites, ...shelf.lists.flatMap((l) => l.items)].filter((id) => !byId.has(id) && !met.current.has(id));
  useEffect(() => {
    if (strange.length === 0) return;
    for (const id of strange) met.current.add(id);
    read();
  }, [strange.join()]);
  const known = (ids: string[]) => ids.flatMap((id) => byId.get(id) ?? []);
  const places = shelf && library ? [
    { id: 'queue', name: t('dance.queue'), dances: known(shelf.queue) },
    { id: 'all', name: t('dance.all'), dances: library },
    { id: 'favorites', name: t('dance.favorites'), dances: known(shelf.favorites) },
    ...shelf.lists.map((l) => ({ id: l.id, name: l.name, dances: known(l.items) })),
  ] : [];
  const place = places.find((p) => p.id === picked) ?? places[1];
  const rows = place?.dances.filter((e) => e.title.toLowerCase().includes(filter.trim().toLowerCase())) ?? [];
  useEffect(() => void list.current?.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest' }), [place?.id]);

  const failed = (e: unknown) => tell({ text: t('dance.failed', { reason: reasonText(e) }) });
  /** `same` is told when it changed nothing. */
  const apply = (c: DancesChange, done: string, same: string) => void change(c).then((undo) => tell({ text: undo ? done : same, undo }), failed);
  const add = (e: MmdEntry, to: string, name: string) => apply({ op: 'add', to, ids: [e.id] }, t('dance.done.added', { name: e.title, list: name }), t('dance.done.there', { name: e.title, list: name }));
  const remove = (e: MmdEntry, from: string, name: string) => {
    const done = t('dance.done.removed', { name: e.title, list: name });
    apply({ op: 'remove', from, ids: [e.id] }, done, done);
  };
  const favorite = (e: MmdEntry) => (shelf!.favorites.includes(e.id) ? remove : add)(e, 'favorites', t('dance.favorites'));
  const notPlayable = (e: MmdEntry) => (e.failed[current] === undefined ? null : motionImportReason(e.failed[current], undefined));
  const play = (e: MmdEntry) => {
    const missed = (reason: string) => tell({ text: t('ring.receipt.danceFailed', { name: e.title, reason }) });
    const why = notPlayable(e);
    if (why !== null) return missed(why);
    dances.play(place!.id === 'queue' ? { start: e.id } : { ids: rows.filter((r) => notPlayable(r) === null).map((r) => r.id), from: place!.id, start: e.id })
      .then((r) => !r.ok && missed(t(r.reason === 'empty' ? 'dance.nonePlayable' : 'ring.receipt.noResponse')), failed);
  };

  const open = (e: MouseEvent<HTMLElement>, of: 'loop' | 'dance', dance?: MmdEntry) => {
    e.preventDefault();
    const again = e.type === 'click' && menu !== null && opener.current === e.currentTarget;
    opener.current = e.currentTarget;
    setMenu(again ? null : { of, ...(dance && { dance }), at: anchorOf(e) });
  };
  const items = (): Item[] => {
    const { of, dance: e } = menu!, { lists, favorites, loop, now: playing } = shelf!;
    if (e === undefined) return DANCE_LOOPS.map((l) => ({ label: t(`dance.loops.${l}`), checked: l === loop, onPick: () => void change({ op: 'loop', loop: l }).catch(failed) }));
    if (of === 'lists') return lists.map((l) => ({ label: l.name, onPick: () => add(e, l.id, l.name) }));
    return [
      ...(e.id === playing ? [] : [{ label: t('dance.playNext'), off: notPlayable(e), onPick: () => apply({ op: 'next', ids: [e.id] }, t('dance.done.next', { name: e.title }), t('dance.done.isNext', { name: e.title })) }]),
      { label: t('dance.addLast'), onPick: () => add(e, 'queue', t('dance.queue')) },
      { label: t('dance.addTo'), off: lists.length === 0 ? t('dance.noLists') : null, onPick: () => setMenu({ ...menu!, of: 'lists' }) },
      { label: t(favorites.includes(e.id) ? 'dance.unfavorite' : 'dance.favorite'), onPick: () => favorite(e) },
      ...(place!.id === 'all' || place!.id === 'favorites' ? [] : [{ label: t('dance.remove', { list: place!.name }), onPick: () => remove(e, place!.id, place!.name) }]),
    ];
  };

  const why = unread ?? (error == null ? null : reasonText(error));
  const nothing = why !== null ? t('dance.unread', { reason: why }) : !place || rows.length > 0 ? null
    : place.dances.length > 0 ? t('dance.notFound')
    : place.id === 'queue' ? t('dance.emptyQueue') : place.id === 'all' ? t('dance.emptyAll') : t('dance.emptyList', { list: place.name });
  return (
    <section className={styles.panel} data-region="" aria-label={t('dance.lists')}>
      <header className={styles.head}>
        {/* The window has no keyboard until the field is pressed. */}
        <div className={styles.search} onPointerDown={() => shell.takeKey()}>
          <SearchField value={filter} label={t('dance.search')} placeholder={t('dance.search')} onChange={setFilter} />
        </div>
        {shelf && (
          <button type="button" className={styles.loop} aria-haspopup="menu" aria-expanded={menu?.of === 'loop'} aria-label={t('dance.loop', { loop: t(`dance.loops.${shelf.loop}`) })} onClick={(e) => open(e, 'loop')}>
            {t(`dance.loops.${shelf.loop}`)}
            <Icon name="chevd" size={14} />
          </button>
        )}
      </header>
      <div role="tablist" aria-label={t('dance.lists')} className={styles.tabs} onWheel={(e) => void (e.currentTarget.scrollLeft += e.deltaY)}>
        {places.map((p) => (
          <button key={p.id} type="button" role="tab" aria-selected={p === place} title={p.name} onClick={() => setPicked(p.id)}>
            <span>{p.name}</span> <small>{p.dances.length}</small>
          </button>
        ))}
      </div>
      {nothing !== null && <p className={styles.nothing}>{nothing}</p>}
      <ul key={place?.id} ref={list} className={styles.rows} onScroll={() => setMenu(null)}>
        {rows.map((e, i) => {
          const off = notPlayable(e), liked = shelf!.favorites.includes(e.id);
          return (
            <li key={e.id} onContextMenu={(ev) => open(ev, 'dance', e)}>
              <button type="button" className={styles.play} aria-current={e.id === now || undefined} aria-disabled={off !== null || undefined} aria-description={off ?? undefined} onClick={() => play(e)}>
                <span className={styles.no}>{e.id === now ? <span className={styles.bars} data-paused={paused || undefined} aria-hidden="true"><i /><i /><i /></span> : i + 1}</span>
                <span className={styles.name} title={[e.title, off].filter(Boolean).join('\n')}>{e.title}</span>
                <span className={styles.length}>{minSec(e.durationS)}</span>
              </button>
              <button type="button" className={styles.key} data-star="" aria-pressed={liked} aria-label={t('dance.favorites')} title={t(liked ? 'dance.unfavorite' : 'dance.favorite')} onClick={() => favorite(e)}>
                <Icon name="star" size={16} />
              </button>
              <button type="button" className={styles.key} aria-haspopup="menu" aria-expanded={menu?.dance === e} aria-label={t('dance.more', { name: e.title })} onClick={(ev) => open(ev, 'dance', e)}>
                <Icon name="more" size={16} />
              </button>
            </li>
          );
        })}
      </ul>
      {note && (
        <div role="status" className={styles.note}>
          <span title={note.text}>{note.text}</span>
          {note.undo && <button type="button" onClick={() => (tell(null), void note.undo!().catch(failed))}>{t('common:actions.undo')}</button>}
        </div>
      )}
      {menu && shelf && <PanelMenu label={menu.dance?.title ?? t('dance.loop', { loop: t(`dance.loops.${shelf.loop}`) })} at={menu.at} opener={opener} onClose={() => setMenu(null)}
        items={items().map((it) => ({ ...it, onPick: () => (setMenu(null), it.onPick()) }))} />}
    </section>
  );
});
