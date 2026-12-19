import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { Fact } from '../../domain';
import { BottomBarSlot } from '../../shell/headerSlot';
import { toast } from '../../shell/toast';
import { Btn, IconBtn, InfoTip, KV, pageKeysOff, SecHead, TextArea } from '../../ui';
import { DarkRow, FootBar } from '../../ui/game';
import { useEvidence, type Evidence } from './data';
import { Frame } from './Detail';
import { Keys } from './Keys';
import { catLabel, catOf, CATS, SRC, stamp } from './model';
import { Block, CAT_ICON, DetailHead, Glyph, Lnk, Quote, SrcMark, useNarrow } from './parts';
import styles from './Votes.module.css';

type How = 'keep' | 'fix' | 'no';
/** A decided row stays in the list with its result: `wait` while the write (or the undo window) runs, then `leave`. */
interface Held {
  fact: Fact;
  how: How;
  phase: 'wait' | 'leave';
}

/** The result shows this long before the row slides out. */
const SHOW_MS = 900;
const LEAVE_MS = 260;
/** 不用记 writes a tombstone and drops the text (memory.py reject); the toast's 撤销 holds it back this long. */
export const UNDO_MS = 4000;

export interface VotesProps {
  asks: Fact[];
  now: number;
  still: boolean;
  /** Ids that arrived while the page was open: their row's lead gets the orange diamond edge. */
  fresh?: ReadonlySet<string>;
  /** Each resolves true when agentd took it. */
  onConfirm: (f: Fact) => Promise<boolean>;
  onFix: (f: Fact, text: string) => Promise<boolean>;
  onDeny: (f: Fact) => Promise<boolean>;
  onJump: (k: 'chat' | 'obs') => void;
  /** The foot bar's key legend. */
  legend: Array<[string[], string]>;
  /** The page's 管理 menu, at the foot bar's right end. */
  manage: ReactNode;
}

/**
 * 待确认 as an inbox: a row per candidate (category glyph, the sentence, where and when it came from, its own 确认并记住),
 * the selected row's detail beside it with the sentence to edit, and one foot bar: 不用记 and 修改后记住 act on the selected row,
 * 全部确认 on every untouched row. Keys 1 2 3 confirm, edit and drop the selected row.
 */
export function Votes({ asks, now, still, fresh, onConfirm, onFix, onDeny, onJump, legend, manage }: VotesProps) {
  const { t } = useTranslation(['memory', 'common']);
  const [held, setHeld] = useState<ReadonlyMap<string, Held>>(new Map());
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [sel, setSel] = useState<string | null>(null);
  // First-seen order, so a confirmed row keeps its place after the reread drops it from `asks`.
  const order = useRef(new Map<string, number>());
  for (const a of asks) if (!order.current.has(a.id)) order.current.set(a.id, order.current.size);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const denies = useRef(new Map<string, () => void>());
  const detail = useRef<HTMLElement>(null);
  const narrow = useNarrow();

  const put = (id: string, h: Held | null) =>
    setHeld((m) => {
      const n = new Map(m);
      if (h) n.set(id, h);
      else n.delete(id);
      return n;
    });
  const later = (id: string, ms: number, run: () => void) => {
    clearTimeout(timers.current.get(id));
    if (still || ms === 0) return run();
    timers.current.set(id, setTimeout(run, ms));
  };
  const leave = (f: Fact, how: How) =>
    later(f.id, SHOW_MS, () => {
      put(f.id, { fact: f, how, phase: 'leave' });
      later(f.id, LEAVE_MS, () => put(f.id, null));
    });
  const draft = (id: string, text: string | null) => setEditing(({ [id]: _, ...rest }) => (text == null ? rest : { ...rest, [id]: text }));

  const decide = (f: Fact, how: How, text?: string) => {
    if (held.has(f.id)) return;
    if (how === 'no') {
      put(f.id, { fact: f, how, phase: 'wait' });
      const commit = () => {
        denies.current.delete(f.id);
        void onDeny(f).then((ok) => (ok ? leave(f, how) : put(f.id, null)));
      };
      denies.current.set(f.id, commit);
      timers.current.set(f.id, setTimeout(commit, UNDO_MS));
      toast(t('votes.ignored'), {
        action: {
          label: t('common:actions.undo'),
          onClick: () => {
            if (!denies.current.has(f.id)) return void toast(t('votes.undoLate'));
            clearTimeout(timers.current.get(f.id));
            denies.current.delete(f.id);
            put(f.id, null);
            toast(t('votes.undone'));
          },
        },
      });
      return;
    }
    put(f.id, { fact: f, how, phase: 'wait' });
    // A rewrite that agentd refused stays in the editor.
    void (how === 'fix' && text != null ? onFix(f, text) : onConfirm(f)).then((ok) => {
      if (!ok) return put(f.id, null);
      draft(f.id, null);
      leave(f, how);
    });
  };

  // Leaving the page within the undo window still sends the 不用记 the user chose.
  useEffect(() => {
    const ts = timers.current;
    const ds = denies.current;
    return () => {
      for (const t of ts.values()) clearTimeout(t);
      for (const run of ds.values()) run();
    };
  }, []);

  const rows = [...asks, ...[...held.values()].map((h) => h.fact).filter((f) => !asks.some((a) => a.id === f.id))].sort(
    (a, b) => (order.current.get(a.id) ?? 0) - (order.current.get(b.id) ?? 0),
  );
  const live = rows.filter((f) => !held.has(f.id));
  const cur = live.find((f) => f.id === sel) ?? live[0] ?? null;
  const text = cur ? (editing[cur.id] ?? cur.text) : '';
  const changed = cur != null && text.trim() !== '' && text.trim() !== cur.text;
  // 全部确认 leaves a row whose sentence is being rewritten.
  const untouched = live.filter((f) => editing[f.id] == null);

  // 1 / 2 / 3 confirm, edit and drop the selected row.
  const keys = useRef({ cur, decide });
  keys.current = { cur, decide };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || !/^[123]$/.test(e.key) || pageKeysOff(e)) return;
      const { cur: f, decide: act } = keys.current;
      if (!f) return;
      e.preventDefault();
      if (e.key === '2') detail.current?.querySelector('textarea')?.focus();
      else act(f, e.key === '1' ? 'keep' : 'no');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <>
      <section className={styles.inbox} aria-label={t('common:status.pending')}>
        <div className={styles.list}>
          <SecHead title={t('common:status.pending')} right={<InfoTip>{t('votes.tip')}</InfoTip>} />
          <div className={styles.rows}>
            {rows.map((f, i) => (
              <Ask
                key={f.id}
                fact={f}
                i={i}
                now={now}
                fresh={fresh?.has(f.id) ?? false}
                held={held.get(f.id) ?? null}
                selected={cur?.id === f.id}
                compact={narrow}
                onSelect={() => setSel(f.id)}
                onKeep={() => decide(f, 'keep')}
              />
            ))}
          </div>
        </div>
        {cur && (
          <aside ref={detail} className={styles.det} aria-label={t('votes.cardLabel', { text: cur.text })}>
            <AskDetail key={cur.id} fact={cur} now={now} text={text} onText={(v) => draft(cur.id, v === cur.text ? null : v)} onJump={onJump} />
          </aside>
        )}
      </section>
      <BottomBarSlot>
        <div className={styles.foot}>
          <FootBar
            label={t('votes.actions')}
            hint={<Keys keys={legend} />}
            actions={
              <>
                <Btn variant="secondary" disabled={!cur} disabledReason={t('votes.noneOpen')} onClick={() => cur && decide(cur, 'no')}>
                  {t('votes.deny')}
                </Btn>
                <Btn variant="secondary" disabled={!changed} disabledReason={t('votes.fixNeedsEdit')} onClick={() => cur && changed && decide(cur, 'fix', text.trim())}>
                  {t('votes.fix')}
                </Btn>
                <Btn
                  variant="primary"
                  disabled={untouched.length === 0}
                  disabledReason={t('votes.noneOpen')}
                  onClick={() => {
                    for (const f of untouched) decide(f, 'keep');
                  }}
                >
                  {t('votes.confirmAll')}
                </Btn>
                {manage}
              </>
            }
          />
        </div>
      </BottomBarSlot>
    </>
  );
}

interface AskProps {
  fact: Fact;
  i: number;
  now: number;
  fresh: boolean;
  held: Held | null;
  selected: boolean;
  /** Below 1200 px the row takes the narrow lead. */
  compact: boolean;
  onSelect: () => void;
  onKeep: () => void;
}

/** An inbox row: the category glyph, the sentence, its category, source and time; a decided row says how and slides out. */
function Ask({ fact: f, i, now, fresh, held, selected, compact, onSelect, onKeep }: AskProps) {
  const { t } = useTranslation(['memory', 'common']);
  const { ev } = useEvidence(f, now);
  return (
    <div className={styles.ask} data-ask={f.id} data-leaving={held?.phase === 'leave' || undefined} title={f.text} style={{ '--i': i } as CSSProperties}>
      <DarkRow
        lead={<Glyph name={CAT_ICON[catOf(f)]} />}
        mark={fresh ? 'new' : 'hollow'}
        title={f.text}
        sub={
          held ? (
            t(`votes.result.${held.how}`)
          ) : (
            <>
              {catLabel(f)} │ {SRC[f.source].full}
              {ev && (
                <>
                  {' │ '}
                  <span className="num">{ev.when}</span>
                </>
              )}
            </>
          )
        }
        selected={selected}
        compact={compact}
        {...(held ? { state: 'busy' as const } : { end: <IconBtn icon="check" size="sm" label={t('votes.keep')} onClick={onKeep} /> })}
        onPress={onSelect}
      />
    </div>
  );
}

/** The selected row's detail: the sentence to edit, where it came from and when, and the line she read or what she saw. wikiItemIn plays as it mounts. */
function AskDetail({ fact: f, now, text, onText, onJump }: { fact: Fact; now: number; text: string; onText: (v: string) => void; onJump: (k: 'chat' | 'obs') => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const { ev } = useEvidence(f, now);
  const cat = CATS.find((c) => c.id === catOf(f));
  return (
    <Frame id={f.id} head={<DetailHead title={catLabel(f)} micro={cat?.en ?? ''} />}>
      <TextArea
        label={t('votes.editLabel')}
        value={text}
        maxLength={500}
        rows={3}
        onChange={onText}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && text !== f.text) {
            e.preventDefault();
            onText(f.text);
          }
        }}
      />
      <KV
        look="row"
        items={[
          {
            key: t('detail.source'),
            value: (
              <>
                <SrcMark src={f.source} /> {SRC[f.source].full}
              </>
            ),
          },
          { key: t('detail.recordedAt'), value: <span className="num">{ev?.when ?? stamp(f.recorded_at, now)}</span> },
        ]}
      />
      <Block title={t('detail.evidence')}>
        <Source ev={ev} onJump={onJump} />
      </Block>
    </Frame>
  );
}

/** 出处: the line she read or what she saw, with its time and the jump to it; nothing read means it came from outside the chat. */
function Source({ ev, onJump }: { ev: Evidence | null; onJump: (k: 'chat' | 'obs') => void }) {
  const { t } = useTranslation('memory');
  if (!ev) return <Quote>{t('source.external')}</Quote>;
  const chat = ev.k === 'chat';
  return (
    <Quote
      meta={
        <>
          {chat ? <Trans t={t} i18nKey="source.chatMeta" values={{ when: ev.when }} components={{ num: <span className="num" /> }} /> : <span className="num">{ev.when}</span>}
          <Lnk onClick={() => onJump(ev.k)}>{chat ? t('source.viewChat') : t('source.viewBrief')}</Lnk>
        </>
      }
    >
      {chat ? (ev.quote ? t('source.quote', { quote: ev.quote }) : t('source.expired')) : t('source.obsSummary', { title: ev.title ?? t('source.obsFallback') })}
    </Quote>
  );
}
