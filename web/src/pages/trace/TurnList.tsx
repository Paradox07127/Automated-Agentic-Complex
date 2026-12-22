import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { AgentdCallError } from '../../bridge/agentd';
import { keyText } from '../../bridge/platformText';
import type { ChartStatus } from '../../charts';
import { formatMs, isoToMs } from '../../domain';
import type { WireTraceTurn } from '../../domain/wire';
import { errText } from '../../features/error/errText';
import { Btn, Empty, Menu, type MenuItem, SearchField, Skel } from '../../ui';
import { GameSeg, StatusLamp } from '../../ui/game';
import { useAttended } from '../home/watchMotion';
import { clockOf, groupOf, hourOf, inFilter, LAMP, no4, type ResFilter, shapeOf, SRC_GROUPS, srcGroupLabel, srcLabel, type SrcGroup, turnLabel } from './data';
import s from './List.module.css';

const PAGE = 40;
const RES: readonly ResFilter[] = ['all', 'fail', 'cut', 'live'];

export interface TurnListProps {
  rows: WireTraceTurn[];
  /** Ordinal of each turn by turn_id, oldest first. */
  noOf: ReadonlyMap<string, number>;
  sel: string | null;
  st: ChartStatus;
  /** Why the list could not be read, when `st` is error. */
  error?: unknown;
  q: string;
  group: SrcGroup;
  res: ResFilter;
  searchRef: RefObject<HTMLInputElement | null>;
  onQ: (q: string) => void;
  onGroup: (g: SrcGroup) => void;
  onRes: (r: ResFilter) => void;
  onPick: (turnId: string) => void;
  onRetry: () => void;
  onChat: () => void;
}

/** The background service is not running; the demo's failed list carries no error and shows as that. */
export const isOffline = (e: unknown) => e == null || (e instanceof AgentdCallError && e.code === 'offline');

/** The turns shown with the list's filters. */
export function visibleTurns(rows: readonly WireTraceTurn[], noOf: ReadonlyMap<string, number>, q: string, group: SrcGroup, res: ResFilter): WireTraceTurn[] {
  const digits = q.replace(/\D/g, '');
  const low = q.toLocaleLowerCase();
  return rows.filter((r) => (group === 'all' || groupOf(r.source) === group) && inFilter(res, shapeOf(r)) && (!q || (r.head ?? '').toLocaleLowerCase().includes(low) || (digits !== '' && String(noOf.get(r.turn_id)) === String(Number(digits)))));
}

export function TurnList({ rows, noOf, sel, st, error, q, group, res, searchRef, onQ, onGroup, onRes, onPick, onRetry, onChat }: TurnListProps) {
  const { t } = useTranslation(['trace', 'common']);
  const [more, setMore] = useState(PAGE);
  const scroll = useRef<HTMLDivElement>(null);
  const attended = useAttended();
  const list = useMemo(() => visibleTurns(rows, noOf, q, group, res), [rows, noOf, q, group, res]);
  // The picked turn is drawn even past the pages opened so far (picked by ↑↓ or a link).
  const at = list.findIndex((r) => r.turn_id === sel);
  const shown = Math.max(more, at + 1);
  const drawn = st === 'ok' && at >= 0;
  const counts = useMemo(() => {
    const n: Record<ResFilter, number> = { all: 0, fail: 0, cut: 0, live: 0 };
    for (const r of rows) {
      const shape = shapeOf(r);
      for (const f of RES) if (inFilter(f, shape)) n[f] += 1;
    }
    return n;
  }, [rows]);
  // Each shown turn's hour heading, and per hour how many turns and failures it holds.
  const hours = useMemo(() => {
    const of = new Map<string, string>();
    const stats = new Map<string, { count: number; bad: number }>();
    for (const x of list) {
      const h = hourOf(isoToMs(x.started_at));
      of.set(x.turn_id, h);
      const stat = stats.get(h) ?? { count: 0, bad: 0 };
      stat.count += 1;
      if (shapeOf(x) === 'fail') stat.bad += 1;
      stats.set(h, stat);
    }
    return { of, stats };
  }, [list]);
  // Also when the picked row first appears, as a link's turn does once the list has loaded; not on every refresh.
  useEffect(() => {
    scroll.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [sel, drawn]);

  let body: ReactNode;
  if (st === 'loading') body = <Skel rows={8} height={54} />;
  else if (st === 'error')
    body = (
      <Empty
        size="compact"
        title={t('list.readFailed')}
        desc={isOffline(error) ? t('list.agentdDown') : errText(error)}
        action={<Btn variant="secondary" size="sm" icon="refresh" onClick={onRetry}>{t('common:actions.retry')}</Btn>}
      />
    );
  else if (rows.length === 0) body = <Empty size="compact" title={t('list.none')} action={<Btn variant="secondary" size="sm" icon="send" onClick={onChat}>{t('list.toChat')}</Btn>} />;
  else if (list.length === 0)
    body = <Empty size="compact" title={t('list.noMatch')} action={<Btn variant="secondary" size="sm" onClick={() => (onQ(''), onGroup('all'), onRes('all'))}>{t('list.showAll')}</Btn>} />;
  else {
    const out: ReactNode[] = [];
    let hour = '';
    for (const r of list.slice(0, shown)) {
      const at = isoToMs(r.started_at);
      const h = hours.of.get(r.turn_id)!;
      if (h !== hour) {
        hour = h;
        const stat = hours.stats.get(h)!;
        out.push(
          <div key={`h${h}`} className={s.hsep} role="presentation">
            {h} │ {t('list.hourTurns', { count: stat.count })}{stat.bad > 0 && <b> │ {t('list.hourFailed', { count: stat.bad })}</b>}
          </div>,
        );
      }
      const shape = shapeOf(r);
      const src = srcLabel(r.source);
      const no = noOf.get(r.turn_id) ?? 0;
      const title = r.head ? `${r.head}${(r.len ?? 0) > r.head.length ? '…' : ''}` : null;
      out.push(
        <button key={r.turn_id} type="button" role="option" className={s.tr} data-s={shape} data-turn={r.turn_id} aria-selected={r.turn_id === sel} onClick={() => onPick(r.turn_id)}>
          <span className={s.h}>{title ?? <span className={s.src}>{src}</span>}</span>
          <span className={s.m}>{[clockOf(at), title ? src : null, formatMs(r.duration_ms)].filter(Boolean).join(' │ ')}</span>
          <span data-sign="" data-s={shape}>
            <StatusLamp state={LAMP[shape]} label={turnLabel(r)} />
          </span>
          <span className={s.no} aria-hidden="true">
            {no4(no)}
          </span>
        </button>,
      );
    }
    if (list.length > shown)
      out.push(
        <span key="more" className={s.more}>
          <Btn variant="text" size="sm" onClick={() => setMore(shown + PAGE)}>
            {t('list.more', { count: Math.min(PAGE, list.length - shown), total: list.length })}
          </Btn>
        </span>,
      );
    body = out;
  }
  return (
    <section className={s.lp} aria-label={t('list.label')}>
      <div className={s.head}>
        <SearchField value={q} label={t('list.search')} placeholder={t('list.searchHint')} inputRef={searchRef} shortcut={keyText('⌘F')} onChange={onQ} onSubmit={() => list[0] && onPick(list[0].turn_id)} />
        <Menu
          label={srcGroupLabel(group)}
          align="right"
          narrowed={group !== 'all'}
          items={[{ kind: 'head', label: t('list.bySource') }, ...SRC_GROUPS.map((id): MenuItem => ({ kind: 'item', label: srcGroupLabel(id), radio: true, checked: id === group, onSelect: () => onGroup(id) }))]}
        />
      </div>
      <div className={s.fil} hidden={st !== 'ok' || rows.length === 0}>
        <GameSeg label={t('list.byResult')} value={res} options={RES.map((f) => ({ value: f, label: `${t(`list.res.${f}`)} ${counts[f]}` }))} onChange={(v) => onRes(v as ResFilter)} />
      </div>
      <div ref={scroll} className={s.scroll} role="listbox" aria-label={t('list.recent')} data-hidden={!attended || undefined}>
        {body}
      </div>
    </section>
  );
}
