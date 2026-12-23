import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get } from '../../bridge/agentd';
import type { HistoryResponse } from '../../bridge/agentd-routes.generated';
import { gameClips } from '../../design/gameClips.generated';
import type { Conversation } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { pronounOf } from '../../i18n';
import { Btn, capCount, CharacterArt, ContextMenu, Field, Icon, Pill, SearchField, type MenuItem } from '../../ui';
import { Diamond, FieldKey, TopicCell, TopicGroup } from '../../ui/game';
import { startClip } from '../../ui/ToggleClip';
import { Play } from './motion';
import { useUnread, type ChatCharacter } from './useChatData';
import styles from './ConvList.module.css';

/** agentd takes a title of 1–80 characters (history.py Conversations title()). */
export const MAX_TITLE = 80;

export interface ConvListProps {
  who: string;
  /** Her contact line atop the column; none while she is not in the roster. */
  contact: ChatCharacter | null;
  /** Not archived, pinned first then newest. */
  conversations: Conversation[];
  archived: Conversation[];
  selected: string | null;
  /** Creating a topic waits for the role. */
  busy: boolean;
  now: number;
  onSelect: (c: Conversation) => void;
  /** Opens a topic at one of its turns. */
  onTurn: (c: Conversation, turnId: string) => void;
  onNew: () => void;
  manageItems: (c: Conversation) => MenuItem[];
  renaming: string | null;
  onRenaming: (id: string | null) => void;
  onRename: (c: Conversation, title: string) => void;
  onDelete: (c: Conversation) => void;
}

/** Characters kept before a found word: the row shows about 14, and the word must be among them. */
const LEAD = 4;

/** 「14:02」 today; another day 「11-02」. */
function whenOf(at: number, now: number): string {
  const d = new Date(at);
  if (d.toDateString() === new Date(now).toDateString()) return formatClock(at);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** What was said around the search, the user's line first (empty for a turn the user did not start): around the whole of `low`, else its
 *  first word found, else from the start, as the index matches pairs of characters. */
function excerpt(texts: string[], low: string): string {
  const said = texts.filter((s) => s.trim() !== '');
  const at = [low, ...low.split(/\s+/)].flatMap((word) => said.map((text) => ({ text, from: text.toLocaleLowerCase().indexOf(word) - LEAD }))).find((x) => x.from >= -LEAD);
  const from = Math.max(0, at?.from ?? 0);
  return (from > 0 ? '…' : '') + (at?.text ?? said[0] ?? '').slice(from, from + 80);
}

/** The row's title box: Enter or leaving it saves, Esc keeps the title. `onDone` also gets the row as it was when the box opened: the save carries that revision. */
function TitleBox({ c, onDone }: { c: Conversation; onDone: (title: string | null, opened: Conversation) => void }) {
  const { t } = useTranslation('chat');
  const done = useRef(false);
  const opened = useRef(c);
  const finish = (title: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(title, opened.current);
  };
  const save = (v: string) => {
    const t = v.trim();
    finish(t && t !== opened.current.title ? t : null);
  };
  return (
    <Field
      label={t('topics.titleField')}
      size="sm"
      defaultValue={c.title}
      maxLength={MAX_TITLE}
      inputRef={(el) => {
        if (el && document.activeElement !== el && !done.current) {
          el.focus();
          el.select();
        }
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          save(e.currentTarget.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          finish(null);
        }
      }}
      onBlur={(e) => save(e.currentTarget.value)}
    />
  );
}

/** One topic card under her contact line: the title and her last line, at the right the time (the topic open now carries 默认 and says
 * where her desktop lines go), under it a mark while it has unread turns; the list takes its right click and keys. */
function TopicCard({ c, on, home, ta, now, unread, editing, onOpen, onDone }: {
  c: Conversation; on: boolean; ta: string; home: boolean; now: number; unread: number; editing: boolean; onOpen: () => void; onDone: (title: string | null, opened: Conversation) => void;
}) {
  const { t } = useTranslation('chat');
  const open = () => {
    if (!editing) onOpen();
  };
  const ref = useRef<HTMLDivElement>(null);
  // snsCellSelectIn on the card that becomes the open one: the white frame fades in, the corner brackets flicker on.
  const was = useRef(on);
  useLayoutEffect(() => {
    if (was.current === on) return;
    was.current = on;
    if (on) startClip(gameClips.snsCellSelectIn, ref.current);
  }, [on]);
  return (
    <TopicCell
      ref={ref}
      role="button"
      tabIndex={0}
      aria-pressed={on}
      title={editing ? <TitleBox c={c} onDone={onDone} /> : c.title}
      sub={home ? t('topics.homeNote', { ta }) : c.preview}
      {...(home ? { tag: <Pill tone="attention">{t('topics.home')}</Pill> } : { time: whenOf(c.updated_at, now) })}
      lead={home}
      selected={on}
      mark={unread > 0 && (
        <span className={styles.dot} data-unread={unread} role="img" aria-label={t('topics.unread', { count: unread })}>
          <Diamond />
        </span>
      )}
      onClick={open}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        open();
      }}
      data-g="cell"
      data-topic={c.id}
      data-archived={c.archived || undefined}
      data-home={home || undefined}
    />
  );
}

/** Her contact line: head, name, her topics' turn count and an orange count of the unread ones. */
function Contact({ c, topics, unread }: { c: ChatCharacter; topics: Conversation[]; unread: number }) {
  const { t } = useTranslation('chat');
  const turns = topics.reduce((n, x) => (x.archived ? n : n + x.turn_count), 0);
  const count = t('topics.messages', { count: turns });
  return (
    <div className={styles.contact} data-contact={c.id} title={t('topics.contactTitle', { name: c.name, messages: count })}>
      <span className={styles.ava}>
        <CharacterArt src={c.head} name={c.name} kind="head" shape="round" w={32} h={32} />
      </span>
      <span className={styles.col}>
        <span className={styles.title}>{c.name}</span>
        <span className={styles.pv}>{count}</span>
      </span>
      {unread > 0 && (
        <span className={styles.unread} data-unread={unread} role="img" aria-label={t('topics.unread', { count: unread })}>
          <Diamond />
          {capCount(unread)}
        </span>
      )}
    </div>
  );
}

/** Her topics: her contact line, the search, the topic open now as 默认, the others under 话题 n, then 已归档 n, and 新话题 at the foot; right click manages a row. */
export function ConvList(p: ConvListProps) {
  const { t } = useTranslation(['chat', 'common']);
  const { conversations, archived, selected, busy, now } = p;
  const [q, setQ] = useState('');
  const [openArch, setOpenArch] = useState(false);
  const [ctx, setCtx] = useState<{ id: string; at: { x: number; y: number } } | null>(null);
  const [menuFor, setMenuFor] = useState(selected);
  if (menuFor !== selected) {
    setMenuFor(selected);
    setCtx(null);
  }
  const root = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const needle = q.trim();
  const low = needle.toLocaleLowerCase();
  const hit = (c: Conversation) => c.title.toLocaleLowerCase().includes(low) || c.preview.toLocaleLowerCase().includes(low);
  // The topic open now is the one her desktop lines go to: agentd's active topic.
  const home = conversations.find((c) => c.active && hit(c)) ?? null;
  const live = conversations.filter((c) => c !== home && hit(c));
  const arch = archived.filter(hit);
  const all = [...conversations, ...archived];
  const unread = useUnread(p.contact?.id ?? null, all, selected);
  const menuRow = all.find((c) => c.id === ctx?.id);
  // The row whose title box opens must be on screen: a search that hides it is cleared.
  const editing = all.find((c) => c.id === p.renaming);
  if (editing && q !== '' && !hit(editing)) setQ('');
  const character = p.contact?.id;
  // The index holds pairs of characters: one alone finds nothing.
  const tooShort = /^[^\x00-\x7f]$/.test(needle);
  const search = useQuery({
    queryKey: ['chat-said', character, needle],
    queryFn: () => get<HistoryResponse>(`/history?${new URLSearchParams({ character: character!, q: needle }).toString()}`),
    enabled: character != null && needle !== '' && !tooShort,
  });
  const said = (search.data?.turns ?? []).flatMap((turn) => all.filter((c) => c.id === turn.conversation_id).map((topic) => ({ turn, topic })));
  const listed = needle === '' || home || live.length > 0 || arch.length > 0 || said.length > 0;
  // data-after fades the list's foot while topics lie below it: macOS shows no scroll bar at rest.
  useLayoutEffect(() => {
    const el = scroll.current!;
    const edge = () => el.toggleAttribute('data-after', el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    const ro = new ResizeObserver(edge);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    el.addEventListener('scroll', edge);
    return () => {
      ro.disconnect();
      el.removeEventListener('scroll', edge);
    };
  }, [listed]);
  const row = (c: Conversation) => (
    <TopicCard
      key={c.id}
      c={c}
      on={c.id === selected}
      home={c === home}
      ta={pronounOf(p.contact?.gender)}
      now={now}
      unread={unread[c.id] ?? 0}
      editing={p.renaming === c.id}
      onOpen={() => {
        setCtx(null);
        p.onSelect(c);
      }}
      onDone={(title, opened) => {
        p.onRenaming(null);
        if (title) p.onRename(opened, title);
      }}
    />
  );
  /** The topic of the row an event came from; with `own`, only an event on the row itself (not in its title box). */
  const topicOf = (e: MouseEvent | KeyboardEvent, own: boolean) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-topic]') : null;
    if (!el || (own && el !== e.target)) return undefined;
    return all.find((c) => c.id === el.dataset.topic);
  };
  const onMenu = (e: MouseEvent) => {
    const c = topicOf(e, false);
    if (!c) return;
    e.preventDefault();
    setCtx({ id: c.id, at: { x: e.clientX, y: e.clientY } });
  };
  const onKey = (e: KeyboardEvent) => {
    const c = topicOf(e, true);
    if (!c) return;
    if (e.key === 'F2' && !c.archived) {
      e.preventDefault();
      p.onRenaming(c.id);
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && !busy) {
      e.preventDefault();
      p.onDelete(c);
    }
  };
  return (
    <nav ref={root} className={styles.root} aria-label={t('topics.label')}>
      {p.contact && <Contact c={p.contact} topics={all} unread={Object.values(unread).reduce((n, x) => n + x, 0)} />}
      <SearchField value={q} label={t('topics.search')} placeholder={t('topics.search')} onChange={setQ} />
      <div ref={scroll} className={styles.scroll}>
        {listed ? (
          <div className={styles.topics} role="group" aria-label={t('topics.whose', { name: p.who })} onContextMenu={onMenu} onKeyDown={onKey}>
            {home && row(home)}
            {live.length > 0 && <TopicGroup icon={<Icon name="g-chat" size={14} />} title={t('topics.label')} count={live.length} />}
            {live.map(row)}
            {arch.length > 0 && needle === '' && (
              <span className={styles.archRow}>
                <button type="button" aria-label={t('topics.archived', { n: arch.length })} aria-expanded={openArch} onClick={() => setOpenArch(!openArch)}>
                  {openArch ? '▾' : '▸'} {t('topics.archived', { n: arch.length })}
                </button>
              </span>
            )}
            {(openArch || needle !== '') && arch.map(row)}
            {said.length > 0 && <TopicGroup icon={<Icon name="search" size={14} />} title={t('topics.said')} count={said.length} />}
            {said.map(({ turn, topic }) => (
              <TopicCell
                key={turn.turn_id}
                role="button"
                tabIndex={0}
                title={excerpt([turn.user_text, turn.reply], low)}
                sub={topic.title}
                time={whenOf(turn.started_at * 1000, now)}
                onClick={() => p.onTurn(topic, turn.turn_id)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  e.preventDefault();
                  p.onTurn(topic, turn.turn_id);
                }}
              />
            ))}
          </div>
        ) : tooShort || search.isError || search.isLoading ? null : (
          <p className={styles.none}>{t('topics.noMatch', { name: p.who, query: needle })}</p>
        )}
        {tooShort && <p className={styles.none}>{t('topics.saidShort')}</p>}
        {search.isError && (
          <p className={styles.none}>
            {t('topics.saidFailed')}{' '}
            <Btn size="sm" variant="text" loading={search.isFetching} onClick={() => void search.refetch()}>
              {t('common:actions.retry')}
            </Btn>
          </p>
        )}
        {(home || live.length > 0) && <Play clip={gameClips.snsCellIn} root={root} />}
      </div>
      <FieldKey icon="plus" disabled={busy} disabledReason={t('topics.busyNew')} onClick={p.onNew}>
        {t('topics.new')}
      </FieldKey>
      <ContextMenu label={menuRow ? t('topics.manage', { title: menuRow.title }) : ''} items={menuRow ? p.manageItems(menuRow) : []} at={menuRow ? (ctx?.at ?? null) : null} onClose={() => setCtx(null)} />
    </nav>
  );
}
