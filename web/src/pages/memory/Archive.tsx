import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import type { Fact, FactKind } from '../../domain';
import { BottomBarSlot, PageHeaderSlot } from '../../shell/headerSlot';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, Empty, ErrBar, Kbd, pageKeysOff, Pill, SecHead, Select, Skel } from '../../ui';
import { IndexCell } from '../../ui/game';
import type { Evidence } from './data';
import { Detail } from './Detail';
import { LeftCol, Plate } from './Index';
import { catName, catOf, CATS, factText, isCandidate, isDormant, matches, plateOf, recentText, SORTERS, SORTS, SRC, ymd, type Cat, type Sort } from './model';
import { AddPop, DeleteCard } from './Papers';
import { DetailCol, List, Panel, Row, SrcMark, useNarrow } from './parts';
import { errorText } from './errors';
import { readCascade } from './useFacts';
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
  const handleClick = useCallback(
    (e: Parameters<NonNullable<Parameters<typeof Row>[0]['onClick']>>[0]) => onActivate(fact, 'key' in e && e.key === 'Enter'),
    [fact, onActivate],
  );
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
        onClick={handleClick}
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
  /** `?sel=` on arrival. */
  initialSel: string | null;
  /** The top bar's 搜索记忆: a search lists the matching memories under 全部. */
  q: string;
  /** Writes; each resolves true when agentd took it, after saying so. */
  write: {
    confirm: (f: Fact) => Promise<boolean>;
    correct: (f: Fact, text: string) => Promise<boolean>;
    reject: (f: Fact) => Promise<boolean>;
    forget: (f: Fact, gone: string[]) => Promise<boolean>;
    mark: (f: Fact, mark: 'locked' | 'quiet', on: boolean) => Promise<boolean>;
    add: (text: string, kind: FactKind) => Promise<boolean>;
  };
  onJump: (ev: Evidence) => void;
  onChat: () => void;
  /** The character whose own memories these are (`?owner=`); its 导出 and 清空 reach only hers. */
  scope?: string | null;
  /** 整理记录 › 导出 清空记忆… at the right of the bottom bar. */
  actions: ReactNode;
  /** Over the nameplate: why nothing new is recorded while what is stored stays usable. */
  notice?: ReactNode;
}

/** 档案：左栏名牌和分类格，中栏搜索、排序、新增和记录行，右栏这条记忆（窄窗是抽屉）；有待确认时先停在「待确认」的收件箱。 */
export function Archive({ facts, fetched, error, onRetry, now, still, interactive, fresh, initialSel, q, write, onJump, onChat, scope = null, actions, notice }: ArchiveProps) {
  const { t } = useTranslation(['memory', 'common']);
  const narrow = useNarrow();
  const ai = usePlugins().light_ai;
  const all = facts ?? EMPTY_FACTS;
  const { asks, active, activeById, countsByCat } = useMemo(() => {
    const nextAsks: Fact[] = [];
    const nextActive: Fact[] = [];
    const byId = new Map<string, Fact>();
    const counts: Record<Cat, number> = { about: 0, pref: 0, deal: 0, exp: 0, other: 0 };
    for (const f of all) {
      if (isCandidate(f)) {
        nextAsks.push(f);
      } else {
        nextActive.push(f);
        byId.set(f.id, f);
        counts[catOf(f)] += 1;
      }
    }
    return { asks: nextAsks, active: nextActive, activeById: byId, countsByCat: counts };
  }, [all]);
  const initialFact = useMemo(() => (initialSel ? all.find((f) => f.id === initialSel) : undefined), [all, initialSel]);
  const [picked, setPicked] = useState<Pick | null>(null);
  const [sort, setSort] = useState<Sort>('new');
  const [sel, setSel] = useState<string | null>(initialSel);
  const [drawer, setDrawer] = useState(initialSel != null);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState<{ fact: Fact; gone: string[] } | null>(null);
  // The card lists what agentd retires with f (memory.py `_tombstone`), and the delete names the same ids.
  const askDelete = useCallback(
    (f: Fact) =>
      void readCascade(f).then(
        (gone) => setDeleting({ fact: f, gone }),
        (e: unknown) => toast(t('archive.deleteFailed', { reason: errorText(e) }), { severity: 'danger' }),
      ),
    [t],
  );
  const [adding, setAdding] = useState(false);
  // Counts the 新增 pops opened: a save closes only the pop it came from, not one opened again after a cancel.
  const addSeq = useRef(0);

  // A selected candidate opens 待确认; any other selection, or a search, opens 全部.
  const searching = q.trim() !== '';
  const auto: Pick = initialFact ? (isCandidate(initialFact) ? 'pending' : 'all') : asks.length > 0 ? 'pending' : 'all';
  const loaded = facts != null && error == null;
  // Settled by the first read since the page opened: candidates that arrive later wait under their cell instead of replacing what is open.
  if (loaded && fetched && (picked == null || (picked === 'pending' && asks.length === 0))) setPicked(picked == null ? auto : 'all');
  const wanted: Pick = picked ?? auto;
  const cat: Pick = wanted === 'pending' && (asks.length === 0 || searching) ? 'all' : wanted;
  // No memories yet: nothing to search or sort, and the empty list says how one gets recorded.
  const blank = loaded && all.length === 0;
  const count = (c: Pick) => (!loaded ? null : c === 'all' ? active.length : c === 'pending' ? asks.length : countsByCat[c]);
  const shown = useMemo(
    () => active.filter((f) => (cat === 'all' || catOf(f) === cat) && matches(f, q)).sort(SORTERS[sort]),
    [active, cat, q, sort],
  );
  const grouped = cat === 'all' && sort === 'new' && !q.trim();
  const groupedRows = useMemo(() => {
    if (!grouped) return null;
    const buckets: Record<Cat, Fact[]> = { about: [], pref: [], deal: [], exp: [], other: [] };
    for (const f of shown) buckets[catOf(f)].push(f);
    return buckets;
  }, [grouped, shown]);
  const order = useMemo(
    () => (groupedRows ? CATS.flatMap((c) => groupedRows[c.id]) : shown),
    [groupedRows, shown],
  );
  const plate = useMemo(() => (loaded ? plateOf(all) : null), [loaded, all]);
  const sortOptions = useMemo(() => SORTS.map((value) => ({ value, label: t(`sort.${value}`) })), [t]);
  const open = (sel ? activeById.get(sel) : undefined) ?? (narrow ? undefined : order[0]);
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

  // ↑ ↓ move the selection, Enter edits it, Delete asks to delete it (those two only while agentd is there); not while typing or over a dialog.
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
  if (error != null) list = <List>{<ErrBar message={t('archive.readFailed', { reason: error })} onRetry={onRetry} />}</List>;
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
  else if (groupedRows) {
    list = (
      <List label={t('archive.listLabel')}>
        {CATS.map((c) => {
          const rows = groupedRows[c.id];
          return rows.length === 0 ? null : (
            <div key={c.id} role="group" aria-label={catName(c.id)} className={styles.grp}>
              <SecHead title={catName(c.id)} count={rows.length} micro={c.en} />
              {rows.map(row)}
            </div>
          );
        })}
      </List>
    );
  } else {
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
  // The bottom bar's key legend: `[↑][↓] 选择  [Enter] 修改 …`; a narrow or short window keeps the first two.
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
        <Plate plate={plate} hint={!blank} selected={cat === 'about'} onClick={() => pick('about')} />
        {cells.map((c, i) => (
          <IndexCell key={c.id} i={i} label={c.label} count={count(c.id) ?? '—'} pressed={cat === c.id} onClick={() => pick(c.id)} />
        ))}
      </LeftCol>
      {cat === 'pending' ? (
        <Votes asks={asks} now={now} still={still} interactive={interactive} initialSel={initialSel} onConfirm={write.confirm} onFix={write.correct} onDeny={write.reject} />
      ) : (
        <section className={styles.ccol} aria-label={t('common:nav.memory')}>
          <div className={styles.crow}>
            <span className={styles.sp} />
            {!blank && <Select label={t('archive.sort')} prefix={t('archive.sort')} value={sort} options={sortOptions} width={124} onChange={(v) => setSort(v as Sort)} />}
            <Btn disabled={!interactive || !ai} disabledReason={ai ? t('votes.off') : offReason('light_ai')} onClick={() => ((addSeq.current += 1), setAdding(true))}>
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
          onCancel={() => setAdding(false)}
          onSave={async (text, kind) => {
            const seq = addSeq.current;
            const ok = await write.add(text, kind);
            if (ok && seq === addSeq.current) setAdding(false);
            return ok;
          }}
        />
      )}
      {cat !== 'pending' && <BottomBarSlot lead={<Kbd variant="bar" held items={legend} />} actions={actions} />}
    </div>
  );
}
