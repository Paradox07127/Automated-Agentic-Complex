import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { Fact } from '../../domain';
import { toast } from '../../shell/toast';
import { Btn, Fold, InfoTip, pageKeysOff, SecHead, TextArea } from '../../ui';
import { Diamond } from '../../ui/game';
import { useEvidence, type Evidence } from './data';
import { catLabel, SRC } from './model';
import { Lnk } from './parts';
import styles from './Votes.module.css';

type How = 'keep' | 'fix' | 'no';
/** A decided card stays on screen with its result: `wait` while the write (or the undo window) runs, then `leave`. */
interface Held {
  fact: Fact;
  how: How;
  phase: 'wait' | 'leave';
}

/** The result bar shows this long before the card slides out (sns_voteresult_in, then the leave). */
const SHOW_MS = 900;
const LEAVE_MS = 260;
/** 不是这样 writes a tombstone and drops the text (memory.py reject); the toast's 撤销 holds it back this long. */
export const UNDO_MS = 4000;

export interface VotesProps {
  asks: Fact[];
  now: number;
  still: boolean;
  /** Ids that arrived while the page was open: an orange diamond on their plate. */
  fresh?: ReadonlySet<string>;
  /** Each resolves true when agentd took it. */
  onConfirm: (f: Fact) => Promise<boolean>;
  onFix: (f: Fact, text: string) => Promise<boolean>;
  onDeny: (f: Fact) => Promise<boolean>;
  onJump: (k: 'chat' | 'obs') => void;
}

/** 待确认：和「全部」同一种深灰行板，出处收在板内折叠里，「确认并记住 / 修改后记住 / 不用记」，键 1 2 3 处理第一条；选完板上是 [已选] 和结果条，然后滑出。 */
export function Votes({ asks, now, still, fresh, onConfirm, onFix, onDeny, onJump }: VotesProps) {
  const { t } = useTranslation(['memory', 'common']);
  const [held, setHeld] = useState<ReadonlyMap<string, Held>>(new Map());
  const [editing, setEditing] = useState<Record<string, string>>({});
  // First-seen order, so a confirmed card keeps its place after the reread drops it from `asks`.
  const order = useRef(new Map<string, number>());
  for (const a of asks) if (!order.current.has(a.id)) order.current.set(a.id, order.current.size);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const denies = useRef(new Map<string, () => void>());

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
    // A rewrite that agentd refused comes back in the editor.
    void (how === 'fix' && text != null ? onFix(f, text) : onConfirm(f)).then((ok) => {
      if (!ok) return put(f.id, null);
      setEditing(({ [f.id]: _, ...rest }) => rest);
      leave(f, how);
    });
  };

  // Leaving the page within the undo window still sends the 不是这样 the user chose.
  useEffect(() => {
    const ts = timers.current;
    const ds = denies.current;
    return () => {
      for (const t of ts.values()) clearTimeout(t);
      for (const run of ds.values()) run();
    };
  }, []);

  const cards = [...asks, ...[...held.values()].map((h) => h.fact).filter((f) => !asks.some((a) => a.id === f.id))].sort(
    (a, b) => (order.current.get(a.id) ?? 0) - (order.current.get(b.id) ?? 0),
  );
  const open = cards.filter((f) => !held.has(f.id) && editing[f.id] == null);

  // 1 / 2 / 3 decide the first open card.
  const first = useRef<Fact | null>(null);
  first.current = open[0] ?? null;
  const act = useRef(decide);
  act.current = decide;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || !/^[123]$/.test(e.key) || pageKeysOff(e)) return;
      const f = first.current;
      if (!f) return;
      e.preventDefault();
      if (e.key === '2') setEditing((x) => ({ ...x, [f.id]: f.text }));
      else act.current(f, e.key === '1' ? 'keep' : 'no');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <section className={styles.votes} aria-label={t('common:status.pending')}>
      <SecHead
        title={t('common:status.pending')}
        right={
          <>
            <InfoTip>{t('votes.tip')}</InfoTip>
            <Btn
              size="sm"
              disabled={open.length === 0}
              disabledReason={t('votes.noneOpen')}
              onClick={() => {
                for (const f of open) decide(f, 'keep');
              }}
            >
              {t('votes.confirmAll')}
            </Btn>
          </>
        }
      />
      <div className={styles.grid}>
        {cards.map((f, i) => (
          <Card
            key={f.id}
            fact={f}
            i={i}
            now={now}
            fresh={fresh?.has(f.id) ?? false}
            held={held.get(f.id) ?? null}
            draft={editing[f.id] ?? null}
            onDraft={(t) => setEditing((x) => (t == null ? (({ [f.id]: _, ...rest }) => rest)(x) : { ...x, [f.id]: t }))}
            onDecide={(how, text) => decide(f, how, text)}
            onJump={onJump}
          />
        ))}
      </div>
    </section>
  );
}

interface CardProps {
  fact: Fact;
  i: number;
  now: number;
  fresh: boolean;
  held: Held | null;
  draft: string | null;
  onDraft: (t: string | null) => void;
  onDecide: (how: How, text?: string) => void;
  onJump: (k: 'chat' | 'obs') => void;
}

function Card({ fact: f, i, now, fresh, held, draft, onDraft, onDecide, onJump }: CardProps) {
  const { t } = useTranslation(['memory', 'common']);
  const { ev } = useEvidence(f, now);
  return (
    <section className={styles.vote} data-theme="dark" data-depth="" data-leaving={held?.phase === 'leave' || undefined} data-ask={f.id} style={{ '--i': i } as CSSProperties} aria-label={t('votes.cardLabel', { text: f.text })}>
      <div className={styles.vt}>
        <span className={styles.cat}>{catLabel(f)}</span>
        <span>{SRC[f.source].full}</span>
        {ev && <span className="num">{ev.when}</span>}
      </div>
      {fresh && (
        <span className={styles.new} role="img" aria-label={t('tag.new')}>
          <Diamond />
        </span>
      )}
      <h3>{f.text}</h3>
      <Source ev={ev} onJump={onJump} />
      {held ? (
        <div className={styles.vres} data-no={held.how === 'no' || undefined} role="status">
          <span>{t('votes.picked', { result: t(`votes.result.${held.how}`) })}</span>
          <div className={styles.bar}>
            <i />
          </div>
        </div>
      ) : draft != null ? (
        <>
          <TextArea
            label={t('votes.editLabel')}
            value={draft}
            maxLength={500}
            rows={2}
            autoFocus
            onChange={onDraft}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onDraft(null);
              }
            }}
          />
          <div className={styles.row2}>
            <Btn variant="secondary" onClick={() => onDraft(null)}>
              {t('common:actions.cancel')}
            </Btn>
            <Btn disabled={!draft.trim()} disabledReason={t('contentEmpty')} onClick={() => onDecide('fix', draft.trim())}>
              {t('votes.saveKeep')}
            </Btn>
          </div>
        </>
      ) : (
        <div className={styles.opts} role="group" aria-label={t('votes.actions')} data-primary-each>
          <Btn variant="primary" onClick={() => onDecide('keep')}>
            {t('votes.keep')}
          </Btn>
          <Btn variant="secondary" onClick={() => onDraft(f.text)}>
            {t('votes.fix')}
          </Btn>
          <Btn variant="text" onClick={() => onDecide('no')}>
            {t('votes.deny')}
          </Btn>
        </div>
      )}
    </section>
  );
}

/** 出处, folded inside the card: closed, the kind and the time; open, the line she read or what she saw, and the jump to it. */
function Source({ ev, onJump }: { ev: Evidence | null; onJump: (k: 'chat' | 'obs') => void }) {
  const { t } = useTranslation('memory');
  if (!ev)
    return (
      <Fold label={t('detail.evidence')} rows={1}>
        <span className={styles.src}>{t('source.external')}</span>
      </Fold>
    );
  const chat = ev.k === 'chat';
  return (
    <Fold label={t('detail.evidence')}>
      <span className={styles.src}>
        {chat ? (ev.quote ? t('source.quote', { quote: ev.quote }) : t('source.expired')) : t('source.obsSummary', { title: ev.title ?? t('source.obsFallback') })}
      </span>
      <span className={styles.srcm}>
        {chat ? <Trans t={t} i18nKey="source.chatMeta" values={{ when: ev.when }} components={{ num: <span className="num" /> }} /> : <span className="num">{ev.when}</span>}
        <Lnk onClick={() => onJump(ev.k)}>{chat ? t('source.viewChat') : t('source.viewBrief')}</Lnk>
      </span>
    </Fold>
  );
}
