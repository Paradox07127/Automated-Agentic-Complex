import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import type { Fact } from '../../domain';
import { BottomBarSlot, PageHeaderSlot } from '../../shell/headerSlot';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { Btn, Empty, Icon, Kbd, PageEmpty, pageKeysOff, Pill, SecHead, Skel, type IconName } from '../../ui';
import { IndexCell } from '../../ui/game';
import type { Evidence } from './data';
import { Detail } from './Detail';
import { LeftCol, Plate } from './Index';
import { catName, catOf, CATS, factText, matches, SRC, ymd, type Cat } from './model';
import { AddPop, DeleteCard } from './Papers';
import { DetailCol, List, Panel, Row, SrcMark, useNarrow } from './parts';
import type { FactWrites } from './useFacts';
import styles from './Cols.module.css';

type Pick = 'all' | Cat;
const CAT_ICON = { all: 'grid', pref: 'm-pref', deal: 'm-deal', exp: 'm-exp', other: 'm-clue' } as const satisfies Record<Exclude<Pick, 'about'>, IconName>;
const EMPTY_FACTS: Fact[] = [];

interface FactRowProps {
  fact: Fact;
  selected: boolean;
  fresh: boolean;
  onActivate: (fact: Fact, edit: boolean) => void;
}

const FactRow = memo(function FactRow({ fact, selected, fresh, onActivate }: FactRowProps) {
  const { t } = useTranslation('memory');
  return (
    <div className={styles.factRow} data-fact={fact.id}>
      <Row
        selected={selected}
        fresh={fresh}
        lead={<SrcMark src={fact.source} />}
        title={factText(fact)}
        sub={
          <>
            <span>{SRC[fact.source].full}</span>
            <span className="num">{ymd(fact.recorded_at)}</span>
          </>
        }
        end={fact.quiet && <Pill tone="mission">{t('tag.quiet')}</Pill>}
        // The row takes Enter before the page's keys do: Enter on a focused row edits it, as the legend says.
        onClick={(e) => onActivate(fact, 'key' in e && e.key === 'Enter')}
      />
    </div>
  );
});

interface ArchiveProps {
  /** Every row of GET /memory; undefined while it loads. */
  facts: Fact[] | undefined;
  /** GET /memory failed. */
  failed: boolean;
  now: number;
  /** False while agentd is gone: 新增 and the keys write nothing. 新增 also waits for AI 对话. */
  interactive: boolean;
  fresh: ReadonlySet<string>;
  initialSel: string | null;
  q: string;
  write: FactWrites;
  onJump: (ev: Evidence) => void;
  onChat: () => void;
  scope: string | null;
  actions: ReactNode;
  notice: ReactNode;
}

export function Archive({ facts, failed, now, interactive, fresh, initialSel, q, write, onJump, onChat, scope, actions, notice }: ArchiveProps) {
  const { t } = useTranslation(['memory', 'common']);
  const narrow = useNarrow();
  const ai = usePlugins().light_ai;
  const all = facts ?? EMPTY_FACTS;
  const [cat, setCat] = useState<Pick>('all');
  const [sel, setSel] = useState<string | null>(initialSel);
  const selected = useRef(sel);
  selected.current = sel;
  const [drawer, setDrawer] = useState(initialSel != null);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState<Fact | null>(null);
  // One object per 新增 pop opened: a save closes only the pop it came from, not one opened again after a cancel.
  const [adding, setAdding] = useState<object | null>(null);

  const searching = q.trim() !== '';
  const loaded = facts != null;
  const blank = loaded && all.length === 0;
  const count = (c: Pick) => (!loaded ? '—' : c === 'all' ? all.length : all.filter((f) => catOf(f) === c).length);
  const shown = useMemo(
    () => all.filter((f) => (cat === 'all' || catOf(f) === cat) && matches(f, q)).sort((a, b) => b.recorded_at - a.recorded_at),
    [all, cat, q],
  );
  const groups = useMemo(
    () => (cat === 'all' && !searching ? CATS.map((id) => ({ id, rows: shown.filter((f) => catOf(f) === id) })).filter((c) => c.rows.length > 0) : null),
    [cat, searching, shown],
  );
  const order = groups ? groups.flatMap((c) => c.rows) : shown;
  // The memory being edited stays open when the search no longer matches it.
  const open = (editing ? all : order).find((f) => f.id === sel) ?? (narrow ? undefined : order[0]);
  const listing = loaded && !blank;

  const pick = (c: Pick) => {
    setCat(c);
    setEditing(false);
    setDrawer(false);
    setSel(null);
  };
  const state = useRef({ narrow, interactive });
  state.current = { narrow, interactive };
  const onActivate = useCallback((f: Fact, isEdit: boolean) => {
    setSel(f.id);
    setEditing(isEdit && state.current.interactive);
    setDrawer(state.current.narrow);
  }, []);

  const keys = useRef({ order, open, listing, interactive, narrow });
  keys.current = { order, open, listing, interactive, narrow };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || pageKeysOff(e)) return;
      const el = e.target instanceof Element ? e.target : null;
      const { order: rows, open: selected, listing: on, interactive: live, narrow: drawn } = keys.current;
      if (!on) return;
      // A focused row is the one the keys act on, though focus alone does not select it.
      const focused = el?.closest('[data-fact]')?.getAttribute('data-fact');
      const cur = rows.find((f) => f.id === focused) ?? selected;
      // Enter and Delete belong to a focused control, unless it is a row of the list.
      const onRow = !el?.closest('button, a, [role="radio"]') || el.closest('[data-fact]') != null;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const i = rows.findIndex((f) => f.id === cur?.id);
        const next = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (!next) return;
        e.preventDefault();
        setSel(next.id);
        setEditing(false);
        document.querySelector<HTMLElement>(`[data-fact="${next.id}"] [role="button"]`)?.focus({ preventScroll: false });
      } else if (e.key === 'Enter' && live && cur && onRow) {
        e.preventDefault();
        setSel(cur.id);
        setEditing(true);
        setDrawer(drawn);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && live && cur && onRow) {
        e.preventDefault();
        setDeleting(cur);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const row = (f: Fact) => (
    <FactRow
      key={f.id}
      fact={f}
      selected={open?.id === f.id}
      fresh={fresh.has(f.id)}
      onActivate={onActivate}
    />
  );

  const level = cat === 'all' ? t('archive.all') : catName(cat);
  let list: ReactNode;
  if (facts == null)
    list = (
      <List>
        <Skel rows={6} height={58} still={failed} />
      </List>
    );
  else if (all.length === 0)
    list = (
      <PageEmpty mark={<Icon name="data" />} title={t('archive.emptyTitle')} desc={t('archive.emptyDesc')}>
        <Btn onClick={onChat}>{t('archive.goChat')}</Btn>
      </PageEmpty>
    );
  else if (shown.length === 0)
    list = (
      <List>
        <Empty inline title={t('archive.noMatch')} />
      </List>
    );
  else if (groups)
    list = (
      <List label={t('archive.listLabel')}>
        {groups.map((c) => (
          <div key={c.id} role="group" aria-label={catName(c.id)} className={styles.grp}>
            <SecHead title={catName(c.id)} count={c.rows.length} />
            {c.rows.map(row)}
          </div>
        ))}
      </List>
    );
  else
    list = (
      <List label={t('archive.listLabel')}>
        <SecHead title={level} count={shown.length} />
        {shown.map(row)}
      </List>
    );

  const cells: Array<{ id: keyof typeof CAT_ICON; label: string }> = [
    { id: 'all', label: t('archive.all') },
    ...CATS.filter((id) => id !== 'about').map((id) => ({ id, label: catName(id) })),
  ];
  const legend = (
    [
      [['↑', '↓'], t('keys.select')],
      [['Enter'], t('common:actions.edit')],
      [['Del'], t('common:actions.delete')],
      [['Esc'], t('keys.home')],
    ] as const
  ).map(([caps, what], i) => ({ keys: caps.map((c) => keyText(c)), label: what, ...(i >= 2 ? { more: true } : {}) }));

  return (
    <div className={styles.body} data-wide={!listing || undefined} data-guide="memory-facts">
      <PageHeaderSlot title={[t('common:nav.memory'), level]} />
      <LeftCol label={t('archive.categories')}>
        {notice}
        {scope != null && <p className={styles.scope}>{t('archive.scope', { who: scope })}</p>}
        <Plate name={loaded ? (all.find((f) => f.kind === 'name')?.text ?? null) : undefined} hint={!blank} selected={cat === 'about'} onClick={() => pick('about')} />
        {cells.map((c, i) => (
          <IndexCell key={c.id} i={i} icon={<Icon name={CAT_ICON[c.id]} size={20} />} label={c.label} count={count(c.id)} pressed={cat === c.id} onClick={() => pick(c.id)} />
        ))}
      </LeftCol>
      <section className={styles.ccol} aria-label={t('common:nav.memory')}>
        <div className={styles.crow}>
          <span className={styles.sp} />
          <Btn disabled={!interactive || !ai} disabledReason={ai ? t('archive.off') : offReason('light_ai')} onClick={() => setAdding({})}>
            {t('archive.add')}
          </Btn>
        </div>
        <Panel>{list}</Panel>
      </section>
      {listing && open && (
        <DetailCol narrow={narrow} open={drawer} label={t('archive.detailLabel')} onClose={() => (setDrawer(false), setEditing(false))}>
          <Detail
            key={open.id}
            fact={open}
            now={now}
            editing={editing}
            interactive={interactive}
            onEdit={(on) => (setSel(open.id), setEditing(on))}
            onSave={(text, from) => write.correct(from, text)}
            onDelete={() => setDeleting(open)}
            onQuiet={(on) => void write.quiet(open, on)}
            onJump={onJump}
            {...(narrow ? { onClose: () => (setDrawer(false), setEditing(false)) } : {})}
          />
        </DetailCol>
      )}
      {deleting && (
        <DeleteCard
          fact={deleting}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const f = deleting;
            setDeleting(null);
            void write.forget(f).then((ok) => {
              // Another memory may have been opened, and edited, while the delete ran.
              if (!ok || selected.current !== f.id) return;
              setSel(null);
              setDrawer(false);
            });
          }}
        />
      )}
      {adding && (
        <AddPop
          // Shared by every character, so one character's own list neither shows nor takes them.
          profile={scope != null || !facts ? [] : (['name', 'birthday'] as const).filter((k) => !facts.some((f) => f.kind === k))}
          onCancel={() => setAdding(null)}
          onSave={async (text, kind) => {
            if (await write.add(text, kind)) setAdding((now) => (now === adding ? null : now));
          }}
        />
      )}
      <BottomBarSlot lead={<Kbd variant="bar" held items={legend} />} actions={actions} />
    </div>
  );
}
