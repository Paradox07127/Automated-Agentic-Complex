import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChartStatus } from '../../charts';
import { formatMs, isoToMs } from '../../domain';
import type { WireTraceTurn } from '../../domain/wire';
import { errText } from '../../features/error/errText';
import { Btn, Empty, Fold, SecHead, Skel } from '../../ui';
import { GameFrame, StatusLamp } from '../../ui/game';
import { clockOf, dayOf, fmtK, headTitle, isCue, LAMP, shapeOf, srcLabel, turnLabel } from './data';
import { StepRows } from './StepRows';
import { longestOf, type Turn } from './steps';
import type { Seq } from './useLogs';
import { logName } from './useLogs';
import cd from './Card.module.css';
import d from './Detail.module.css';
import rw from './Raw.module.css';
import t from './Trace.module.css';

/** The head's barcode band (mailpanel title deco, redrawn); text only for the eye. */
function Band({ no, trace }: { no: number | null; trace: string | null }) {
  return (
    <svg viewBox="0 0 340 56" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
      <path d="M40 0h300v56H40z" fill="currentColor" />
      <path d="M40 0h14L40 56z" fill="var(--ef-surface-2)" />
      <g fill="var(--ef-surface-2)">
        <rect x="54" y="0" width="12" height="12" />
        <rect x="66" y="12" width="12" height="12" />
        <rect x="54" y="24" width="12" height="12" />
        <rect x="66" y="40" width="12" height="16" />
      </g>
      <path d="M96 14l9-9 9 9h-6v10h-6V14zM96 32h18v3H96zM96 38h18v2H96z" fill="var(--ef-on-accent)" opacity=".85" />
      <text x="126" y="20" fill="var(--ef-on-accent)" fontSize="9" fontWeight="600" letterSpacing="1.4" fontFamily="'HarmonyOS Sans SC', sans-serif">
        TRACE // {trace ? `${trace.slice(0, 4).toUpperCase()}-${no != null ? String(no).padStart(4, '0') : '----'}` : '----'}
      </text>
      {/* Ends 6 short of the end block at x = 296. */}
      <text x="126" y="33" textLength="164" fill="var(--ef-on-accent)" opacity=".6" fontSize="9" letterSpacing="1.2" fontFamily="'HarmonyOS Sans SC', sans-serif">AIC // RUN RECORD // LOCAL ONLY</text>
      <g fill="var(--ef-on-accent)">
        {Array.from({ length: 18 }, (_, i) => (
          <rect key={i} x={126 + i * 6 + (i % 3)} y="40" width={1 + ((i * 7) % 3)} height="11" />
        ))}
      </g>
      <path d="M296 0h44v56h-44z" fill="var(--ef-surface-3)" />
      <path d="M306 8v7M302.5 11.5h7M306 41v7M302.5 44.5h7M318 14h14M320 20h10M318 26h14M320 32h10M318 38h14" stroke="var(--ef-text-2)" strokeWidth="1.5" />
      <rect x="186" y="53" width="30" height="3" fill="var(--ef-tri-a)" />
      <rect x="220" y="53" width="30" height="3" fill="var(--ef-tri-b)" />
      <rect x="254" y="53" width="24" height="3" fill="var(--ef-tri-c)" />
    </svg>
  );
}

const unit = (text: string) => {
  const m = /^(.*) (\S+)$/.exec(text);
  return m ? (
    <>
      {m[1]}
      <small>{m[2]}</small>
    </>
  ) : (
    text
  );
};

/** The copied events keep no text: every {len, head} gets a blank head, and error_message goes. */
function blankHeads(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(blankHeads);
  if (v === null || typeof v !== 'object') return v;
  const keys = Object.keys(v);
  if (keys.length === 2 && 'len' in v && 'head' in v) return { len: v.len, head: '' };
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'error_message').map(([k, x]) => [k, blankHeads(x)]));
}

export interface TurnDetailProps {
  row: WireTraceTurn | null;
  /** Null for a turn outside the recent list. */
  no: number | null;
  turn: Turn | null;
  st: ChartStatus;
  /** Why the turn could not be read; none when the list itself failed. */
  error?: unknown;
  emptyText: string;
  convTitle: string | null;
  /** Error and warning lines around the turn. */
  related: Seq[];
  onRetry: () => void;
  onOpenChat: (() => void) | null;
  onLogs: () => void;
  onCopy: (text: string, done: string) => void;
}

/** The head band: the state's bars, TURN and its number, the title, the barcode band. */
function Head({ row, no, shape, title, sub }: { row: WireTraceTurn | null; no: number | null; shape?: string | null; title: string; sub?: ReactNode }) {
  return (
    <div className={d.hd} data-s={shape ?? undefined}>
      <span className={d.bars} aria-hidden="true">
        <i />
        <i />
      </span>
      <span className={d.no}>
        <small aria-hidden="true">TURN</small>
        <b>{row && no != null ? String(no).padStart(3, '0') : '----'}</b>
      </span>
      <span className={d.ttl}>
        <b title={title}>{title}</b>
        {sub && <small title={typeof sub === 'string' ? sub : undefined}>{sub}</small>}
      </span>
      <span className={d.band}>
        <Band no={no} trace={row?.trace_id ?? null} />
      </span>
    </div>
  );
}

export function TurnDetail({ row, no, turn, st, error, emptyText, convTitle, related, onRetry, onOpenChat, onLogs, onCopy }: TurnDetailProps) {
  const { t: tr } = useTranslation(['trace', 'common']);
  const shape = row ? shapeOf(row) : null;
  if (!row || !turn || st !== 'ok') {
    const msg = st === 'error' ? tr('detail.readFailed') : emptyText;
    return (
      <GameFrame label={tr('detail.label')}>
        <div className={d.dt}>
          <Head row={row} no={no} title={row ? (headTitle(row) ?? srcLabel(row.source)) : ''} />
          <div className={d.scroll}>
            {st === 'loading' ? (
              <Skel rows={3} />
            ) : (
              <Empty
                size="compact"
                title={msg}
                desc={st === 'error' && error != null ? errText(error) : undefined}
                action={
                  st === 'error' ? (
                    <Btn variant="secondary" size="sm" icon="refresh" onClick={onRetry}>{tr('common:actions.retry')}</Btn>
                  ) : row && onOpenChat ? (
                    <Btn variant="secondary" size="sm" icon="ext" onClick={onOpenChat}>{tr('detail.openInChat')}</Btn>
                  ) : undefined
                }
              />
            )}
          </div>
        </div>
      </GameFrame>
    );
  }
  const start = isoToMs(row.started_at);
  const title = turn.input && !isCue(turn.input) ? turn.input.split('\n')[0]! : (headTitle(row) ?? srcLabel(row.source));
  const top = longestOf(turn.steps);
  const tok = turn.tokens;
  const input = tok ? tok.in + (tok.cache ?? 0) + (tok.write ?? 0) : 0;
  const relatedBlock: ReactNode =
    related.length > 0 ? (
      <div className={cd.related}>
        <span>{tr('detail.related', { count: related.length })}</span>
        {related.map((l) => (
          <div key={l.key} className={cd.rl} data-l={l.level}>
            <span>{l.at != null ? clockOf(l.at, true) : '—'}</span>
            <span>{logName(l.source)}</span>
            <span title={l.text}>{l.text}</span>
          </div>
        ))}
        <span>
          <Btn variant="text" size="sm" onClick={onLogs}>{tr('detail.relatedMore')}</Btn>
        </span>
      </div>
    ) : null;
  const failed = turn.steps.some((x) => x.st === 'fail');
  return (
    <GameFrame label={tr('detail.label')}>
      <div className={d.dt}>
        <Head row={row} no={no} shape={shape} title={title} sub={`${convTitle ? `${tr('detail.conv', { title: convTitle })} │ ` : ''}trace ${row.trace_id}`} />
        <div className={d.scroll} key={row.turn_id}>
          <div className={d.metar}>
            <span className={d.ctag}>{srcLabel(row.source)}</span>
            <span className={d.when}>
              &lt; {dayOf(start)} {clockOf(start)} &gt;
            </span>
            {shape && <StatusLamp state={LAMP[shape]} label={turnLabel(row)} />}
            {turn.code && <span className={`${t.mono} ${d.code}`}>{turn.code}</span>}
            <span className={d.sp} />
            {onOpenChat && (
              <Btn variant="secondary" size="sm" icon="ext" onClick={onOpenChat}>
                {tr('detail.openInChat')}
              </Btn>
            )}
          </div>
          <div className={d.rband}>
            <div className={d.ro} data-k={shape === 'fail' ? 'bad' : undefined}>
              <b>{shape === 'run' ? `${formatMs(row.duration_ms)}…` : unit(formatMs(row.duration_ms))}</b>
              <span>{tr('detail.duration')}</span>
            </div>
            <div className={d.ro}>
              <b>{turn.ttft != null ? unit(formatMs(turn.ttft)) : '—'}</b>
              <span>{tr('steps.kv.firstToken')}</span>
            </div>
            <div className={d.ro}>
              <b>{tok ? fmtK(input + tok.out) : '—'}</b>
              <span>{tok && tok.cache != null && input > 0 ? `token │ ${tr('detail.cacheShare', { pct: Math.round((tok.cache / input) * 100) })}` : 'token'}</span>
            </div>
            <div className={d.ro}>
              <b>{turn.cost != null ? <><small>$</small>{turn.cost.toFixed(3)}</> : '—'}</b>
              <span>{tr('steps.kv.cost')}</span>
            </div>
            <div className={d.ro} data-k="txt">
              <b>{turn.model ?? tr('detail.noModel')}</b>
              <span>{[row.provider, row.account_label].filter(Boolean).join(' │ ') || '—'}</span>
            </div>
          </div>
          <section className={cd.pn} aria-label={tr('detail.steps')}>
            <SecHead
              title={tr('detail.steps')}
              count={turn.steps.length}
              right={
                <span className={cd.sub}>
                  {top && top.dur > 0 && (
                    <span className={cd.lg}>
                      <i aria-hidden="true" />
                      {tr('detail.longest', { name: top.name, ms: formatMs(top.dur) })}
                    </span>
                  )}
                  {turn.ttft != null && (
                    <span className={cd.lg}>
                      <i data-d="" aria-hidden="true" />
                      {tr('steps.kv.firstToken')}
                    </span>
                  )}
                </span>
              }
            />
            <StepRows turn={turn} related={relatedBlock} onCopy={(text) => onCopy(text, tr('detail.copied'))} />
          </section>
          {!failed && relatedBlock}
          <Fold
            id="raw-events"
            label={tr('detail.rawEvents')}
            count={turn.events.length}
            summary={tr('detail.rawSummary')}
            right={
              <Btn variant="text" size="sm" icon="copy" onClick={() => onCopy(JSON.stringify(turn.events.map(({ text: _text, ...e }) => blankHeads(e)), null, 2), tr('detail.copiedJson'))}>
                {tr('detail.copyJson')}
              </Btn>
            }
          >
            <div className={rw.evt}>
              <table>
                <thead>
                  <tr>
                    <th>+ms</th>
                    <th>{tr('detail.col.event')}</th>
                    <th>{tr('detail.col.status')}</th>
                    <th>{tr('detail.col.process')}</th>
                  </tr>
                </thead>
                <tbody>
                  {turn.events.map((e, i) => (
                    <tr key={i} data-f={e.status === 'failed' || undefined}>
                      <td className={t.num}>{Math.round(isoToMs(e.t_wall) - start)}</td>
                      <td className={t.mono}>{e.kind}</td>
                      <td>{e.status}</td>
                      <td>{e.producer ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Fold>
        </div>
      </div>
    </GameFrame>
  );
}
