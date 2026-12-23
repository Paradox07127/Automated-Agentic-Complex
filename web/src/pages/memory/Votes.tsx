import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { dayKey, type Fact } from '../../domain';
import { toast } from '../../shell/toast';
import { Btn, focusNext, pageKeysOff } from '../../ui';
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

const isNew = (f: Fact, now: number) => dayKey(f.recorded_at) === dayKey(now);

interface VotesProps {
  asks: Fact[];
  now: number;
  still: boolean;
  /** False while memory is off or agentd is gone: the foot keys and the number keys write nothing. */
  interactive: boolean;
  initialSel: string | null;
  onConfirm: (f: Fact) => Promise<boolean>;
  onFix: (f: Fact, text: string) => Promise<boolean>;
  onDeny: (f: Fact) => Promise<boolean>;
}

export function Votes({ asks, now, still, interactive, initialSel, onConfirm, onFix, onDeny }: VotesProps) {
  const { t } = useTranslation(['memory', 'common']);
  const [held, setHeld] = useState<ReadonlyMap<string, Held>>(new Map());
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [sel, setSel] = useState<string | null>(initialSel);
  // First-seen order, so a confirmed row keeps its place after the reread drops it from `asks`.
  const order = useRef(new Set<string>());
  for (const a of asks) order.current.add(a.id);
  const rows = [...order.current].flatMap((id) => asks.find((a) => a.id === id) ?? held.get(id)?.fact ?? []);
  order.current = new Set(rows.map((f) => f.id));
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const denies = useRef(new Map<string, () => void>());
  const field = useRef<HTMLTextAreaElement>(null);

  const put = (id: string, h: Held | null) => {
    setHeld((m) => {
      const n = new Map(m);
      if (h) n.set(id, h);
      else n.delete(id);
      return n;
    });
  };
  const later = (id: string, ms: number, run: () => void) => (still ? run() : void timers.current.set(id, setTimeout(run, ms)));
  const leave = (f: Fact, how: How) =>
    later(f.id, SHOW_MS, () => {
      put(f.id, { fact: f, how, phase: 'leave' });
      later(f.id, LEAVE_MS, () => put(f.id, null));
    });
  const draft = (id: string, text: string | null) => setEditing(({ [id]: _, ...rest }) => (text == null ? rest : { ...rest, [id]: text }));

  const decide = (f: Fact, how: How, text?: string) => {
    if (held.has(f.id)) return;
    put(f.id, { fact: f, how, phase: 'wait' });
    if (how === 'no') {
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
            focusNext(`[data-ask="${f.id}"] button`);
            toast(t('votes.undone'));
          },
        },
      });
      return;
    }
    // A rewrite that agentd refused stays in the editor.
    void (text != null ? onFix(f, text) : onConfirm(f)).then((ok) => {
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

  const live = rows.filter((f) => !held.has(f.id));
  const cur = live.find((f) => f.id === sel) ?? live[0] ?? null;
  const text = cur ? (editing[cur.id] ?? cur.text) : '';
  /** The rewritten sentence; undefined while it stands as it came (a trailing space is no edit). */
  const rewrite = (f: Fact) => {
    const d = editing[f.id]?.trim();
    return d === f.text ? undefined : d;
  };
  const blank = text.trim() === '';
  const untouched = live.filter((f) => rewrite(f) == null);
  const fresh = live.filter((f) => isNew(f, now)).length;
  // The row on show stays on show while it is live, whatever comes back above it; a row waiting on its confirm or
  // rewrite gets the mail back if agentd refuses it.
  const waiting = sel != null ? held.get(sel) : undefined;
  useEffect(() => {
    if (cur && cur.id !== sel && (waiting == null || waiting.how === 'no')) setSel(cur.id);
  }, [cur, sel, waiting]);

  const keep = (f: Fact) => {
    const d = rewrite(f);
    decide(f, d == null ? 'keep' : 'fix', d);
  };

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

  const off = !interactive ? t('votes.off') : !cur ? t('votes.noneOpen') : undefined;
  return (
    <>
      <section className={styles.list} aria-label={t('votes.title')}>
        {rows.map((f, i) => (
          <Ask key={f.id} fact={f} i={i} now={now} held={held.get(f.id)} selected={cur?.id === f.id} onSelect={() => setSel(f.id)} />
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
          disabled={off != null || untouched.length === 0}
          disabledReason={off ?? t('votes.noneOpen')}
          onClick={() => {
            for (const f of untouched) decide(f, 'keep');
          }}
        >
          {t('votes.confirmAll')}
        </Btn>
        {fresh > 0 && <span className={styles.count}>{t('votes.newCount', { total: live.length, count: fresh })}</span>}
        <span className={styles.sp} />
        <Btn size="lg" minWidth={157} variant="secondary" tail="close" disabled={off != null} disabledReason={off} onClick={() => decide(cur!, 'no')}>
          {t('votes.deny')}
        </Btn>
        <Btn size="lg" minWidth={187} variant="primary" disabled={off != null || blank} disabledReason={off ?? t('votes.emptyText')} onClick={() => keep(cur!)}>
          {t('votes.keep')}
        </Btn>
      </div>
    </>
  );
}

function Ask({ fact: f, i, now, held, selected, onSelect }: { fact: Fact; i: number; now: number; held: Held | undefined; selected: boolean; onSelect: () => void }) {
  const { t } = useTranslation('memory');
  const { ev } = useEvidence(f, now);
  const verb = f.source === 'observed_context' ? 'seen' : f.source === 'inferred_hypothesis' ? 'inferred' : 'said';
  return (
    <div className={styles.ask} data-ask={f.id} data-leaving={held?.phase === 'leave' || undefined} style={{ '--i': i } as CSSProperties}>
      <MailRow
        kind={t(`votes.kind.${catOf(f)}`)}
        title={unmasked(f.text)}
        sub={held ? t(`votes.result.${held.how}`) : t(`votes.from.${ev?.k ?? 'none'}.${verb}`, { when: ev?.when ?? stamp(f.recorded_at, now) })}
        isNew={isNew(f, now)}
        newLabel={t('tag.new')}
        selected={selected}
        busy={held != null}
        onPress={onSelect}
      />
    </div>
  );
}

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
