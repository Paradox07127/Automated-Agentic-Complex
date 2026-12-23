import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { get, seg } from '../../bridge/agentd';
import type { MemoryCascadeResponse } from '../../bridge/agentd-routes.generated';
import { keyText } from '../../bridge/platformText';
import type { Fact } from '../../domain';
import { BottomBarSlot, PageHeaderSlot } from '../../shell/headerSlot';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, Empty, ErrBar, Kbd, pageKeysOff, Pill, SecHead, Select, Skel } from '../../ui';
import { IndexCell } from '../../ui/game';
import type { Evidence } from './data';
import { Detail } from './Detail';
import { LeftCol, Plate } from './Index';
import { catName, catOf, CATS, factText, isCandidate, isDormant, matches, recentText, SORTERS, SORTS, SRC, ymd, type Cat, type Sort } from './model';
import { AddPop, DeleteCard } from './Papers';
import { DetailCol, List, Panel, Row, SrcMark, useNarrow } from './parts';
import { errorText } from '../../features/error/recordError';
import type { FactWrites } from './useFacts';
import { Votes } from './Votes';
import styles from './Cols.module.css';

type Pick = 'pending' | 'all' | Cat;
const EMPTY_FACTS: Fact[] = [];

interface FactRowProps {
  fact: Fact;
  selected: boolean;
  fresh: boolean;
  uses: string | null;
  onActivate: (fact: Fact, edit: boolean) => void;
}

const FactRow = memo(function FactRow({ fact, selected, fresh, uses, onActivate }: FactRowProps) {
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
            {uses && (
              <span>
                <Trans t={t} i18nKey="archive.uses" count={Number.parseInt(uses, 10)} values={{ n: uses }} components={{ num: <span className="num" /> }} />
              </span>
            )}
          </>
        }
        end={
          <>
            {fact.locked && <Pill tone="mission">{t('tag.locked')}</Pill>}
            {fact.quiet && <Pill tone="mission">{t('tag.quiet')}</Pill>}
            {isDormant(fact) && <Pill>{t('tag.dormantRow')}</Pill>}
          </>
        }
        // The row takes Enter before the page's keys do: Enter on a focused row edits it, as the legend says.
        onClick={(e) => onActivate(fact, 'key' in e && e.key === 'Enter')}
      />
    </div>
  );
});

interface ArchiveProps {
  /** Every row of GET /memory, candidates included; undefined while it loads. */
  facts: Fact[] | undefined;
  /** False while `facts` is still the cache from before the page opened: the read after it answers first. */
  fetched: boolean;
  /** Why GET /memory failed; null when it did not. */
  error: string | null;
  onRetry: () => void;
  now: number;
  still: boolean;
  /** False while agentd is gone: 待确认's foot bar, 新增 and the keys write nothing. 新增 also waits for AI 对话. */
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

export function Archive({ facts, fetched, error, onRetry, now, still, interactive, fresh, initialSel, q, write, onJump, onChat, scope, actions, notice }: ArchiveProps) {
  const { t } = useTranslation(['memory', 'common']);
  const narrow = useNarrow();
  const ai = usePlugins().light_ai;
  const all = facts ?? EMPTY_FACTS;
  const { asks, active } = useMemo(() => ({ asks: all.filter(isCandidate), active: all.filter((f) => !isCandidate(f)) }), [all]);
  const initialFact = initialSel ? all.find((f) => f.id === initialSel) : undefined;
  const [picked, setPicked] = useState<Pick | null>(null);
  const [sort, setSort] = useState<Sort>('new');
  const [sel, setSel] = useState<string | null>(initialSel);
  const [drawer, setDrawer] = useState(initialSel != null);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState<{ fact: Fact; gone: string[] } | null>(null);
  // The card lists what agentd retires with f (memory.py `_tombstone`), and the delete names the same ids.
  const askDelete = (f: Fact) =>
    void get<MemoryCascadeResponse>(`/memory/facts/${seg(f.id)}/cascade`).then(
      (r) => setDeleting({ fact: f, gone: r.fact_ids }),
      (e: unknown) => toast(t('archive.deleteFailed', { reason: errorText(e) }), { severity: 'danger' }),
    );
  // One object per 新增 pop opened: a save closes only the pop it came from, not one opened again after a cancel.
  const [adding, setAdding] = useState<object | null>(null);

  const searching = q.trim() !== '';
  const auto: Pick = initialFact ? (isCandidate(initialFact) ? 'pending' : 'all') : asks.length > 0 ? 'pending' : 'all';
  const loaded = facts != null && error == null;
  // Settled by the first read since the page opened: candidates that arrive later wait under their cell instead of replacing what is open.
  if (loaded && fetched && (picked == null || (picked === 'pending' && asks.length === 0))) setPicked(picked == null ? auto : 'all');
  const wanted: Pick = picked ?? auto;
  const cat: Pick = wanted === 'pending' && (asks.length === 0 || searching) ? 'all' : wanted;
  const blank = loaded && all.length === 0;
  const count = (c: Pick) => (!loaded ? '—' : c === 'all' ? active.length : c === 'pending' ? asks.length : active.filter((f) => catOf(f) === c).length);
  const shown = useMemo(
    () => active.filter((f) => (cat === 'all' || catOf(f) === cat) && matches(f, q)).sort(SORTERS[sort]),
    [active, cat, q, sort],
  );
  const groups = useMemo(
    () => (cat === 'all' && sort === 'new' && !searching ? CATS.map((c) => ({ ...c, rows: shown.filter((f) => catOf(f) === c.id) })).filter((c) => c.rows.length > 0) : null),
    [cat, sort, searching, shown],
  );
  const order = groups ? groups.flatMap((c) => c.rows) : shown;
  const open = active.find((f) => f.id === sel) ?? (narrow ? undefined : order[0]);
  const listing = cat !== 'pending' && loaded && all.length > 0;

  const pick = (c: Pick) => {
    setPicked(c);
    setEditing(false);
    setDrawer(false);
    setSel(null);
  };
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;
  const onActivate = useCallback((f: Fact, isEdit: boolean) => {
    setSel(f.id);
    setEditing(isEdit);
    setDrawer(narrowRef.current);
  }, []);

  const keys = useRef({ order, open, listing, interactive, narrow, askDelete });
  keys.current = { order, open, listing, interactive, narrow, askDelete };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || pageKeysOff(e)) return;
      const el = e.target instanceof Element ? e.target : null;
      const { order: rows, open: selected, listing: on, interactive: live, narrow: drawn, askDelete: onDel } = keys.current;
      if (!on) return;
      // A focused row is the one the keys act on, though focus alone does not select it.
      const focused = el?.closest('[data-fact]')?.getAttribute('data-fact');
      const cur = rows.find((f) => f.id === focused) ?? selected;
      // Enter and Delete belong to a focused control, unless it is a row of the list.
      const onRow = !el?.closest('button, a, [role="radio"]') || el.closest('[data-fact]') != null;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const i = rows.findIndex((f) => f.id === cur?.id);
        const next = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (!next) return;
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
        onDel(cur);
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
      uses={recentText(f, now)}
      onActivate={onActivate}
    />
  );

  let list: ReactNode;
  if (error != null) list = <List><ErrBar message={t('archive.readFailed', { reason: error })} onRetry={onRetry} /></List>;
  else if (facts == null)
    list = (
      <List>
        <Skel rows={6} height={58} />
      </List>
    );
  else if (all.length === 0)
    list = (
      <List>
        <Empty
          icon="data"
          title={t('archive.emptyTitle')}
          desc={t('archive.emptyDesc')}
          action={
            <Btn onClick={onChat}>
              {t('archive.goChat')}
            </Btn>
          }
        />
      </List>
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
            <SecHead title={catName(c.id)} count={c.rows.length} micro={c.en} />
            {c.rows.map(row)}
          </div>
        ))}
      </List>
    );
  else {
    const c = CATS.find((x) => x.id === cat);
    list = (
      <List label={t('archive.listLabel')}>
        <SecHead title={c ? catName(c.id) : t('archive.all')} count={shown.length} {...(c ? { micro: c.en } : {})} />
        {shown.map(row)}
      </List>
    );
  }

  const cells: Array<{ id: Pick; label: string }> = [
    ...(asks.length > 0 ? [{ id: 'pending' as const, label: t('votes.title') }] : []),
    { id: 'all', label: t('archive.all') },
    ...CATS.filter((c) => c.id !== 'about').map((c) => ({ id: c.id, label: catName(c.id) })),
  ];
  const level = cat === 'pending' ? t('votes.title') : cat === 'all' ? t('archive.all') : catName(cat);
  const wide = cat === 'pending' || !listing;
  const legend = (
    [
      [['↑', '↓'], t('keys.select')],
      [['Enter'], t('common:actions.edit')],
      [['Del'], t('common:actions.delete')],
      [['Esc'], t('keys.home')],
    ] as const
  ).map(([caps, what], i) => ({ keys: caps.map((c) => keyText(c)), label: what, ...(i >= 2 ? { more: true } : {}) }));

  return (
    <div className={styles.body} data-wide={(wide && cat !== 'pending') || undefined} data-inbox={cat === 'pending' || undefined} data-guide="memory-facts">
      <PageHeaderSlot title={[t('common:nav.memory'), level]} />
      <LeftCol label={t('archive.categories')}>
        {notice}
        {scope != null && <p className={styles.scope}>{t('archive.scope', { who: scope })}</p>}
        <Plate name={loaded ? (active.find((f) => f.kind === 'name')?.text ?? null) : undefined} hint={!blank} selected={cat === 'about'} onClick={() => pick('about')} />
        {cells.map((c, i) => (
          <IndexCell key={c.id} i={i} label={c.label} count={count(c.id)} pressed={cat === c.id} onClick={() => pick(c.id)} />
        ))}
      </LeftCol>
      {cat === 'pending' ? (
        <Votes asks={asks} now={now} still={still} interactive={interactive} initialSel={initialSel} onConfirm={write.confirm} onFix={write.correct} onDeny={write.reject} />
      ) : (
        <section className={styles.ccol} aria-label={t('common:nav.memory')}>
          <div className={styles.crow}>
            <span className={styles.sp} />
            {!blank && <Select label={t('archive.sort')} prefix={t('archive.sort')} value={sort} options={SORTS.map((value) => ({ value, label: t(`sort.${value}`) }))} width={124} onChange={(v) => setSort(v as Sort)} />}
            <Btn disabled={!interactive || !ai} disabledReason={ai ? t('votes.off') : offReason('light_ai')} onClick={() => setAdding({})}>
              {t('archive.add')}
            </Btn>
          </div>
          <Panel>{list}</Panel>
        </section>
      )}
      {!wide && open && (
        <DetailCol narrow={narrow} open={drawer} label={t('archive.detailLabel')} onClose={() => (setDrawer(false), setEditing(false))}>
          <Detail
            key={open.id}
            fact={open}
            now={now}
            editing={editing}
            onEdit={setEditing}
            onSave={(text, from) => write.correct(from, text)}
            onDelete={() => askDelete(open)}
            onMark={(mark, on) => void write.mark(open, mark, on)}
            onJump={onJump}
            {...(narrow ? { onClose: () => (setDrawer(false), setEditing(false)) } : {})}
          />
        </DetailCol>
      )}
      {deleting && (
        <DeleteCard
          fact={deleting.fact}
          gone={deleting.gone.map((id) => all.find((f) => f.id === id) ?? null)}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const { fact: f, gone } = deleting;
            setDeleting(null);
            void write.forget(f, gone).then((ok) => {
              if (ok && sel === f.id) setSel(null);
              if (ok) setDrawer(false);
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
      {cat !== 'pending' && <BottomBarSlot lead={<Kbd variant="bar" held items={legend} />} actions={actions} />}
    </div>
  );
}
