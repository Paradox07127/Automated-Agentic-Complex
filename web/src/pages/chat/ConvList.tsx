import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import { formatClock, type Conversation } from '../../domain';
import { intlLocale } from '../../i18n';
import { Btn, ContextMenu, Field, IconBtn, Pill, SearchField, type MenuItem } from '../../ui';
import { Diamond, WhiteCapsule } from '../../ui/game';
import { playClip } from '../../ui/ToggleClip';
import { Face } from './CharTabs';
import { CellsIn } from './motion';
import { useUnread, type ChatCharacter } from './useChatData';
import styles from './ConvList.module.css';

/** agentd takes a title of 1–80 characters (history.py Conversations title()). */
const MAX_TITLE = 80;

export interface ConvListProps {
  /** Her name: the topics' group label. */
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
  folded: boolean;
  onFold: () => void;
  onSelect: (c: Conversation) => void;
  onNew: () => void;
  manageItems: (c: Conversation) => MenuItem[];
  /** The row whose title box is open. */
  renaming: string | null;
  onRenaming: (id: string | null) => void;
  onRename: (c: Conversation, title: string) => void;
  /** Delete or ⌫ on a row. */
  onDelete: (c: Conversation) => void;
}

export const sameDay = (at: number, now: number) => new Date(at).toDateString() === new Date(now).toDateString();

export function whenOf(at: number, now: number): string {
  if (sameDay(at, now)) return formatClock(at);
  return new Date(at).toLocaleDateString(intlLocale(), { month: 'short', day: 'numeric' });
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

/** One topic card: her square head, the title, her last line under it, at the title's right 默认 on her active topic and a state capsule (执行中, else 置顶 or the time, which the default leaves out); the list takes its right click and keys. */
function TopicCard({ c, who, on, now, working, editing, onOpen, onDone }: {
  c: Conversation; who: ChatCharacter | undefined; on: boolean; now: number; working: boolean; editing: boolean; onOpen: () => void; onDone: (title: string | null, opened: Conversation) => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const live = working && c.active;
  // agentd puts her desktop lines into her active topic.
  const dflt = c.active && !c.archived;
  const open = () => {
    if (!editing) onOpen();
  };
  const ref = useRef<HTMLDivElement>(null);
  // snsCellSelectIn on the card that becomes the open one: the white frame fades in, the corner brackets flicker on.
  const was = useRef(on);
  useLayoutEffect(() => {
    if (was.current === on) return;
    was.current = on;
    if (on) playClip(gameClips.snsCellSelectIn, ref.current);
  }, [on]);
  return (
    <div
      ref={ref}
      role="button"
      tabIndex={0}
      className={styles.card}
      aria-pressed={on}
      title={c.title}
      onClick={open}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        open();
      }}
      data-g="cell"
      data-topic={c.id}
      data-archived={c.archived || undefined}
    >
      {on && (
        <>
          <span className={styles.rim} data-g="sel" aria-hidden="true" />
          <span className={styles.corners} data-g="selFrame" aria-hidden="true" />
        </>
      )}
      <span className={styles.cava}>
        <Face c={who} />
      </span>
      <span className={styles.cname}>{editing ? <TitleBox c={c} onDone={onDone} /> : c.title}</span>
      <span className={styles.pv}>{c.preview}</span>
      <span className={styles.ends}>
        {dflt && (
          <Pill tone="attention" title={t('topics.defaultTitle')}>
            {t('topics.default')}
          </Pill>
        )}
        {(!dflt || live) && (
          <span className={styles.chip} data-tone={c.pinned ? 'pin' : live ? 'live' : undefined}>
            {c.pinned ? t('topics.pinned') : live ? t('common:status.working') : whenOf(c.updated_at, now)}
          </span>
        )}
      </span>
    </div>
  );
}

/** Her contact line: head, name, her topics' message count and an orange count of the unread ones; folded, the head alone. */
function Contact({ c, topics, open, folded }: { c: ChatCharacter; topics: Conversation[]; open: string | null; folded: boolean }) {
  const { t } = useTranslation('chat');
  const unread = useUnread(c.id, topics, open);
  const turns = topics.reduce((n, x) => (x.archived ? n : n + x.turn_count), 0);
  const count = t('topics.messages', { count: turns });
  return (
    <div className={styles.contact} data-contact={c.id} title={folded ? t('topics.contactTitle', { name: c.name, messages: count }) : undefined}>
      <span className={styles.ava}>
        <Face c={c} />
      </span>
      {!folded && (
        <>
          <span className={styles.col}>
            <span className={styles.title}>{c.name}</span>
            <span className={styles.pv}>{count}</span>
          </span>
          {unread > 0 && (
            <span className={styles.unread} data-unread={unread} role="img" aria-label={t('topics.unread', { count: unread })}>
              <Diamond />
              {unread > 99 ? '99+' : unread}
            </span>
          )}
        </>
      )}
    </div>
  );
}

/** Her topics: her contact line, head (fold, search), pinned first, then 已归档 N, and 新话题 at the foot; right click manages a row. */
export function ConvList(p: ConvListProps) {
  const { t } = useTranslation('chat');
  const busyNew = t('topics.busyNew');
  const { conversations, archived, selected, busy, now, folded } = p;
  const [q, setQ] = useState('');
  const [openArch, setOpenArch] = useState(false);
  const [ctx, setCtx] = useState<{ id: string; at: { x: number; y: number } } | null>(null);
  const [menuFor, setMenuFor] = useState(selected);
  if (menuFor !== selected) {
    setMenuFor(selected);
    setCtx(null);
  }
  const root = useRef<HTMLElement>(null);
  const needle = q.trim();
  const hit = (c: Conversation) => needle === '' || c.title.includes(needle) || c.preview.includes(needle);
  const live = conversations.filter(hit);
  const arch = archived.filter(hit);
  const all = [...conversations, ...archived];
  const menuRow = all.find((c) => c.id === ctx?.id);
  // The row whose title box opens must be on screen: a search that hides it is cleared.
  const editing = all.find((c) => c.id === p.renaming);
  if (editing && q !== '' && !hit(editing)) setQ('');
  const newLabel = busy ? busyNew : t('topics.new');
  const row = (c: Conversation) => (
    <TopicCard
      key={c.id}
      c={c}
      who={p.contact ?? undefined}
      on={c.id === selected}
      now={now}
      working={busy}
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
    <nav ref={root} className={styles.root} aria-label={t('topics.label')} data-fold={folded || undefined}>
      {p.contact && <Contact c={p.contact} topics={all} open={selected} folded={folded} />}
      <div className={styles.head}>
        <IconBtn icon="g-fold" size="sm" label={folded ? t('topics.expand') : t('topics.collapse')} onClick={p.onFold} />
        {!folded && <SearchField value={q} label={t('topics.search')} placeholder={t('topics.search')} onChange={setQ} />}
      </div>
      {!folded && (
        <div className={styles.scroll}>
          {live.length > 0 || arch.length > 0 || needle === '' ? (
            <div className={styles.topics} role="group" aria-label={t('topics.whose', { name: p.who })} onContextMenu={onMenu} onKeyDown={onKey}>
              {live.map(row)}
              {arch.length > 0 && needle !== '' && arch.map(row)}
              {arch.length > 0 && needle === '' && (
                <>
                  <span className={styles.archRow}>
                    <Btn variant="text" size="sm" icon="chev" aria-expanded={openArch} onClick={() => setOpenArch(!openArch)}>
                      {t('topics.archived', { n: arch.length })}
                    </Btn>
                  </span>
                  {openArch && arch.map(row)}
                </>
              )}
            </div>
          ) : (
            <p className={styles.none}>{t('topics.noMatch', { name: p.who, query: needle })}</p>
          )}
          {live.length > 0 && <CellsIn root={root} />}
        </div>
      )}
      <div className={styles.foot}>
        {folded ? (
          <IconBtn icon="g-plus" size="sm" label={newLabel} disabled={busy} onClick={p.onNew} />
        ) : (
          <WhiteCapsule size="lg" icon="g-plus" label={t('topics.new')} disabled={busy} disabledReason={busyNew} onClick={p.onNew} />
        )}
      </div>
      <ContextMenu label={menuRow ? t('topics.manage', { title: menuRow.title }) : ''} items={menuRow ? p.manageItems(menuRow) : []} at={menuRow ? (ctx?.at ?? null) : null} onClose={() => setCtx(null)} />
    </nav>
  );
}
