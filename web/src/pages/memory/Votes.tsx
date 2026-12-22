import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { dayKey, type Fact } from '../../domain';
import { toast } from '../../shell/toast';
import { Btn, pageKeysOff } from '../../ui';
import { MailNote, MailRow } from '../../ui/game';
import { useEvidence } from './data';
import { unmasked } from '../../i18n/unmask';
import { catLabel, catOf, stamp } from './model';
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

/** A candidate first recorded today is new; one recorded on an earlier day has been seen again. */
const isNew = (f: Fact, now: number) => dayKey(f.recorded_at) === dayKey(now);

export interface VotesProps {
  asks: Fact[];
  now: number;
  still: boolean;
  /** False while memory is off or agentd is gone: the foot keys and the number keys write nothing. */
  interactive: boolean;
  /** The row to show first (`?sel=`). */
  initialSel?: string | null;
  /** Each resolves true when agentd took it. */
  onConfirm: (f: Fact) => Promise<boolean>;
  onFix: (f: Fact, text: string) => Promise<boolean>;
  onDeny: (f: Fact) => Promise<boolean>;
}

/**
 * 待确认 as the game mailbox: a row per candidate, the selected row's mail beside it with the sentence to edit, and the
 * keys at the page's foot: 全部确认 at the left for every untouched row, 不用记 and 确认并记住 at the right for the selected
 * one (an edited sentence is kept as edited). Keys 1 2 3 confirm, edit and drop the selected row.
 */
export function Votes({ asks, now, still, interactive, initialSel = null, onConfirm, onFix, onDeny }: VotesProps) {
  const { t } = useTranslation(['memory', 'common']);
  const [held, setHeld] = useState<ReadonlyMap<string, Held>>(new Map());
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [sel, setSel] = useState<string | null>(initialSel);
  // First-seen order, so a confirmed row keeps its place after the reread drops it from `asks`.
  const order = useRef(new Map<string, number>());
  const seen = useRef(0);
  for (const a of asks) if (!order.current.has(a.id)) order.current.set(a.id, (seen.current += 1));
  for (const id of order.current.keys()) if (!held.has(id) && !asks.some((a) => a.id === id)) order.current.delete(id);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const denies = useRef(new Map<string, () => void>());
  const field = useRef<HTMLTextAreaElement>(null);

  const put = (id: string, h: Held | null) => {
    // Every way out of a decision ends here, its timer run or cleared.
    if (!h) timers.current.delete(id);
    setHeld((m) => {
      const n = new Map(m);
      if (h) n.set(id, h);
      else n.delete(id);
      return n;
    });
  };
  const later =(id: string, ms: number, run: () => void) => {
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
  // A trailing space is no edit; an emptied field keeps nothing to remember.
  const edited = (f: Fact) => editing[f.id] != null && editing[f.id]?.trim() !== f.text;
  const blank = cur != null && text.trim() === '';
  const untouched = live.filter((f) => !edited(f));
  const fresh = live.filter((f) => isNew(f, now)).length;
  // The row on show stays on show while it is live, whatever comes back above it; a row waiting on its confirm or
  // rewrite gets the mail back if agentd refuses it.
  const waiting = sel != null ? held.get(sel) : undefined;
  useEffect(() => {
    if (cur && cur.id !== sel && (waiting == null || waiting.how === 'no')) setSel(cur.id);
  }, [cur, sel, waiting]);

  // 确认并记住: the sentence as it stands in the field, rewritten or not.
  const keep = (f: Fact) => {
    const d = editing[f.id];
    return d != null && d.trim() !== f.text ? decide(f, 'fix', d.trim()) : decide(f, 'keep');
  };

  // 1 / 2 / 3 confirm, edit and drop the selected row.
  const keys = useRef({ cur, keep, decide, blank, interactive });
  keys.current = { cur, keep, decide, blank, interactive };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || !/^[123]$/.test(e.key) || pageKeysOff(e)) return;
      const { cur: f, keep: yes, decide: act, blank: empty, interactive: on } = keys.current;
      if (!f || !on) return;
      e.preventDefault();
      if (e.key === '2') field.current?.focus();
      else if (e.key === '3') act(f, 'no');
      else if (!empty) yes(f);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const off = interactive ? undefined : t('votes.off');
  return (
    <>
      <section className={styles.list} aria-label={t('votes.title')}>
        {rows.map((f, i) => (
          <Ask key={f.id} fact={f} i={i} now={now} held={held.get(f.id) ?? null} selected={cur?.id === f.id} onSelect={() => setSel(f.id)} />
        ))}
      </section>
      {cur && (
        <aside className={styles.det} aria-label={t('votes.cardLabel', { text: cur.text })}>
          <AskMail key={cur.id} fact={cur} now={now} text={text} field={field} onText={(v) => draft(cur.id, v === cur.text ? null : v)} />
        </aside>
      )}
      <div className={styles.foot} role="group" aria-label={t('votes.actions')}>
        <Btn
          size="lg"
          minWidth={172}
          tail="chev"
          disabled={!interactive || untouched.length === 0}
          disabledReason={off ?? t('votes.noneOpen')}
          onClick={() => {
            for (const f of untouched) decide(f, 'keep');
          }}
        >
          {t('votes.confirmAll')}
        </Btn>
        {fresh > 0 && <span className={styles.count}>{t('votes.newCount', { total: live.length, count: fresh })}</span>}
        <span className={styles.sp} />
        <Btn size="lg" minWidth={157} variant="secondary" tail="close" disabled={!interactive || !cur} disabledReason={off ?? t('votes.noneOpen')} onClick={() => cur && decide(cur, 'no')}>
          {t('votes.deny')}
        </Btn>
        <Btn size="lg" minWidth={187} variant="primary" disabled={!interactive || !cur || blank} disabledReason={off ?? (cur ? t('votes.emptyText') : t('votes.noneOpen'))} onClick={() => cur && keep(cur)}>
          {t('votes.keep')}
        </Btn>
      </div>
    </>
  );
}

interface AskProps {
  fact: Fact;
  i: number;
  now: number;
  held: Held | null;
  selected: boolean;
  onSelect: () => void;
}

/** Where a candidate came from, in one line: 从今天 14:22 的对话里推断. */
function useFrom(f: Fact, now: number): string {
  const { t } = useTranslation('memory');
  const { ev } = useEvidence(f, now);
  const verb = f.source === 'observed_context' ? 'seen' : f.source === 'inferred_hypothesis' ? 'inferred' : 'said';
  if (!ev) return t(`votes.from.none.${verb}`, { when: stamp(f.recorded_at, now) });
  return t(`votes.from.${ev.k}.${verb}`, { when: ev.when });
}

/** An inbox row: the short kind written top to bottom, the sentence, where it came from; a decided row says how and slides out. */
function Ask({ fact: f, i, now, held, selected, onSelect }: AskProps) {
  const { t } = useTranslation(['memory', 'common']);
  const from = useFrom(f, now);
  return (
    <div className={styles.ask} data-ask={f.id} data-leaving={held?.phase === 'leave' || undefined} style={{ '--i': i } as CSSProperties}>
      <MailRow
        kind={t(`votes.kind.${catOf(f)}`)}
        title={unmasked(f.text)}
        sub={held ? t(`votes.result.${held.how}`) : from}
        isNew={isNew(f, now)}
        newLabel={t('tag.new')}
        selected={selected}
        busy={held != null}
        onPress={onSelect}
      />
    </div>
  );
}

/** The selected row's mail: the sentence, what confirming it does, where it was read from, and the sentence to edit. */
function AskMail({ fact: f, now, text, field, onText }: { fact: Fact; now: number; text: string; field: RefObject<HTMLTextAreaElement | null>; onText: (v: string) => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const { ev, pending, error } = useEvidence(f, now);
  const body = pending
    ? t('common:status.loading')
    : error
      ? t('source.loadFailed')
      : !ev
        ? t('source.external')
      : ev.k === 'chat'
        ? ev.quote
          ? t('votes.said', { quote: ev.quote })
          : ev.missing
        : t('votes.saw', { title: ev.title ?? t('source.obsFallback'), when: ev.when });
  return (
    <MailNote
      title={unmasked(f.text)}
      kind={catLabel(f)}
      time={<span className="num">{stamp(f.recorded_at, now)}</span>}
      lead={t(`votes.lead.${catOf(f)}`)}
      quote={{ title: t('votes.whereFrom'), body }}
      text={text}
      original={f.text}
      textLabel={t('votes.editLabel')}
      maxLength={500}
      textRef={field}
      onText={onText}
    />
  );
}
