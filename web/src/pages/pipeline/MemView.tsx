import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { Btn, ErrBar } from '../../ui';
import { GameTable, StatusLamp, type GameTableRow } from '../../ui/game';
import { purposeLabel, type Change, type Digest, type Run } from './data';
import { None, Panel, Reads } from './Detail';
import { isBad, reasonText, runLamp, runState } from './labels';
import { median } from './model';
import styles from './Views.module.css';

const SYM: Readonly<Record<Change['op'], string>> = { add: '+', upd: '~', del: '−' };

const countOps = (xs: readonly Change[]) =>
  (['add', 'upd', 'del'] as const).map((op) => ({ op, n: xs.filter((x) => x.op === op).length })).filter((c) => c.n > 0);

function Ops({ changes }: { changes: readonly Change[] }) {
  const { t } = useTranslation('pipeline');
  return (
    <span className={styles.ops}>
      {countOps(changes).map(({ op, n }) => (
        <span key={op}>
          <b className="num">
            {SYM[op]}
            {n}
          </b>
          {t(`mem.op.${op}`)}
        </span>
      ))}
    </span>
  );
}

function Changes({ changes }: { changes: readonly Change[] }) {
  const { t } = useTranslation('pipeline');
  return (
    <div className={styles.changes}>
      {changes.map((c, i) => (
        <div key={i} className={styles.change} data-op={c.op}>
          <span className={styles.op}>
            <b aria-hidden="true">{SYM[c.op]}</b>
            {t(`mem.op.${c.op}`)}
          </span>
          <span className={styles.tx}>{c.text}</span>
          {c.cand && <span className={styles.cand}>{t('mem.candidate')}</span>}
          {c.was && <span className={styles.was}>{t('mem.was', { text: c.was })}</span>}
        </div>
      ))}
    </div>
  );
}

export interface MemViewProps {
  runs: Run[];
  digest: ReadonlyMap<string, Digest>;
  /** Runs whose detail could not be read: what they wrote is unknown. */
  unread: ReadonlySet<string>;
  onRetry: () => void;
  today: Run[];
  picked: string | null;
  selected: string | null;
  onSelect: (id: string) => void;
  onRecord: (id: string) => void;
  onChat: () => void;
}

export function MemView({ runs, digest, unread, onRetry, today, picked, selected, onSelect, onRecord, onChat }: MemViewProps) {
  const { t } = useTranslation('pipeline');
  const cols = [
    { key: 'at', label: t('col.time'), width: '52px' },
    { key: 'use', label: t('col.purpose'), width: '68px' },
    { key: 'res', label: t('col.result'), width: '108px' },
    { key: 'what', label: t('mem.col.what'), width: 'minmax(0, 1fr)' },
    { key: 'ms', label: t('col.duration'), width: '56px', opt: true },
    { key: 'model', label: t('col.model'), width: 'minmax(80px, 0.5fr)', opt: true },
  ];
  const done = today.filter((r) => r.state !== 'running');
  const written = today.flatMap((r) => digest.get(r.id)?.changes ?? []);
  const fails = today.filter((r) => isBad(r.state)).length;
  const p50 = median(done.flatMap((r) => (r.end != null ? [r.end - r.at] : [])));
  const last = [...today, ...runs.filter((r) => r.purpose === 'extract')].find((r) => r.state !== 'running');
  const missing = today.filter((r) => unread.has(r.id)).length;
  // The asked-for batch opens once its changes arrive; a row opened or closed by hand stays so.
  const want = picked != null && (digest.get(picked)?.changes.length ?? 0) > 0 ? picked : null;
  const [expanded, setExpanded] = useState<string[]>(want ? [want] : []);
  const [opened, setOpened] = useState(want);
  if (want !== opened) {
    setOpened(want);
    if (want && !expanded.includes(want)) setExpanded([...expanded, want]);
  }
  const rows: GameTableRow[] = runs.map((r) => {
    const d = digest.get(r.id);
    const changes = d?.changes ?? [];
    const bad = isBad(r.state);
    return {
      id: r.id,
      ...(bad ? { tone: 'fail' as const } : r.state === 'running' ? { tone: 'run' as const } : {}),
      cells: {
        at: <span className="num">{formatClock(r.at)}</span>,
        use: purposeLabel(r.purpose),
        res: <StatusLamp {...runLamp(r.state)} />,
        what: bad ? (
          <span className={styles.bad}>
            {d?.code ? t('stateWhy', { state: runState(r.state) ?? '', why: reasonText(d.code) }) : runState(r.state)}
          </span>
        ) : changes.length > 0 ? (
          <Ops changes={changes} />
        ) : (
          '—'
        ),
        ms: <span className="num">{r.end != null ? `${Math.round((r.end - r.at) / 1000)} s` : '—'}</span>,
        model: <span className={styles.mono}>{r.model}</span>,
      },
      ...(changes.length > 0 ? { body: <Changes changes={changes} /> } : {}),
      ...(r.state !== 'running'
        ? {
            end: (
              <span className={styles.rowAct}>
                <Btn size="sm" variant="ghost" onClick={() => onRecord(r.id)}>
                  {t('sheet.title')}
                </Btn>
              </span>
            ),
          }
        : {}),
    };
  });
  if (runs.length === 0)
    return (
      <Panel title={t('mem.log')} count={0} micro="CONSOLIDATE LOG">
        <None
          title={t('mem.none')}
          desc={t('mem.noneHint')}
          icon="data"
          action={
            <Btn size="sm" variant="secondary" onClick={onChat}>
              {t('mem.toChat')}
            </Btn>
          }
        />
      </Panel>
    );
  return (
    <>
      {missing > 0 && <ErrBar message={t('mem.unread', { count: missing })} onRetry={onRetry} />}
      <Reads
        cells={[
          missing === 0 ? { value: written.length, unit: countOps(written).map(({ op, n }) => `${SYM[op]}${n}`).join(' ') || undefined, label: t('mem.read.written') } : { value: '—', label: t('mem.read.written') },
          { value: p50 == null ? '—' : Math.round(p50 / 1000), unit: p50 == null ? undefined : 's', label: t('read.median'), opt: true },
          { value: fails, label: t('mem.read.failed'), tone: fails > 0 ? 'bad' : 'ink' },
          { value: last ? formatClock(last.end ?? last.at) : '—', label: t('mem.read.last'), tone: 'ink' },
        ]}
      />
      <Panel title={t('mem.log')} count={runs.length} micro="CONSOLIDATE LOG" tip={t('mem.logTip')}>
        <GameTable label={t('mem.log')} columns={cols} rows={rows} selected={selected} onSelect={onSelect} expanded={expanded} onExpandedChange={setExpanded} />
      </Panel>
    </>
  );
}
