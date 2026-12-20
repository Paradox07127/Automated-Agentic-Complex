import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MmdEntry, MmdListResult } from '../../bridge';
import { Btn, Empty, SecHead, Skel } from '../../ui';
import { DarkRow, JumpChips, StateGlyph, StatusLamp } from '../../ui/game';
import { motionImportReason } from '../../features/character/labels';
import i18next from '../../i18n';
import styles from './Library.module.css';

type MmdState = MmdEntry['characters'][number];

const PENDING: MmdState = { id: '', state: 'pending', reason: null };

/** Her bake state of a dance; a character the library has not reached yet waits for the sync. */
export const stateOf = (e: MmdEntry, character: string): MmdState => e.characters.find((c) => c.id === character) ?? PENDING;

/** Why a dance does not play on her; null once it is baked. */
export const notBaked = (s: MmdState): string | null => (s.state === 'baked' ? null : s.state === 'failed' ? motionImportReason(s.reason ?? '', undefined) : i18next.t('mmd:library.awaitingSync'));

export type MmdFilter = 'all' | 'ready';

const FILTERS: readonly MmdFilter[] = ['all', 'ready'];

/** How many dances she can play; the filter chips show only when some can and some cannot. */
const counts = (entries: MmdEntry[], current: string) => {
  const ready = entries.filter((e) => stateOf(e, current).state === 'baked').length;
  return { ready, tabs: ready > 0 && ready < entries.length };
};

/** The rows a filter chip and the search keep; the chip keeps every row while the chips are not drawn. */
export const filtered = (entries: MmdEntry[], current: string, f: MmdFilter, query = '', tabs?: boolean) => {
  const q = query.trim().toLowerCase();
  const tab = f === 'all' || !(tabs ?? counts(entries, current).tabs) ? entries : entries.filter((e) => stateOf(e, current).state === 'baked');
  return q ? tab.filter((e) => [e.title, e.role, e.project].some((x) => x?.toLowerCase().includes(q))) : tab;
};

interface LibraryProps {
  data: MmdListResult | undefined;
  /** `mmd.list` threw: its error code. */
  error: string | null | false;
  onRetry: () => void;
  current: string;
  sel: string | undefined;
  onPick: (e: MmdEntry) => void;
  filter?: MmdFilter;
  onFilter?: (f: MmdFilter) => void;
  /** The page's search above the list. */
  query?: string;
  /** A row's right end: its place in her list (yellow, 1-based), its +, or nothing. */
  place?: (e: MmdEntry) => { queue?: number; onAdd?: () => void; addOff?: string | null } | null;
  /** A key the selected row does not handle itself (Enter, +, F2, Delete). */
  onKey?: (e: MmdEntry, key: string) => boolean;
  /** What opens under the selected row (its inspector). */
  open?: (e: MmdEntry) => ReactNode;
  /** The heading's right end, after the filter: the page's 导入 MMD…. */
  action?: ReactNode;
  /** The empty library's one action: the page's 导入 MMD… as the primary key. */
  empty?: ReactNode;
  /** Between the heading and the rows: the page's search and its status strip. */
  under?: ReactNode;
}

/** m:ss of a dance's length. */
export const length = (s: number) => {
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

/** 读取失败：失败灯和原因，下面「重试」。MMD 页的每个读失败条都用它。 */
export function ReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  return (
    <div className={styles.err} role="alert">
      <StatusLamp onDark wrap state="failed" label={message} />
      <Btn size="sm" icon="refresh" onClick={onRetry}>
        {t('common:actions.retry')}
      </Btn>
    </div>
  );
}

/** 舞曲库：「所有角色共用」标题和数目，右边 全部 / 可播放 和页面给的导入键，下面页面给的搜索；每支舞一条深色行：▶、名字、镜头 / 音乐 / 口型标签、待同步、时长、行尾黄色序号或白圆 +；选中的行下面展开它的检查器。库空时是引导导入的空状态。 */
export function Library(p: LibraryProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const list = useRef<HTMLUListElement>(null);
  const d = p.data;
  const head = (filter?: ReactNode, action: ReactNode = p.action) => (
    <>
      <div className={styles.hd}>
        <SecHead variant="panel" title={t('library.shared')} {...(d?.ok && d.entries.length > 0 ? { count: d.entries.length } : {})} hue="ink" />
        {filter}
        {action}
      </div>
      {p.under}
    </>
  );
  if (p.error !== false || d?.ok === false)
    return (
      <>
        {head()}
        <ReadError
          message={t('library.readFailed', {
            reason:
              p.error === false && d?.ok === false
                ? motionImportReason(d.reason, d.detail)
                : t(p.error === 'not_implemented' ? 'features:character.notSupported' : 'features:character.rendererNoResponse'),
          })}
          onRetry={p.onRetry}
        />
      </>
    );
  if (!d)
    return (
      <>
        {head()}
        <Skel rows={4} />
      </>
    );
  if (d.entries.length === 0)
    return (
      <>
        {head(undefined, null)}
        <Empty icon="upload" title={t('library.emptyTitle')} desc={t('library.emptyDesc')} action={p.empty} />
      </>
    );

  const { tabs } = counts(d.entries, p.current);
  const f = tabs ? (p.filter ?? 'all') : 'all';
  const rows = filtered(d.entries, p.current, f, p.query, tabs);

  const onKeyDown = (e: MmdEntry, i: number) => (k: KeyboardEvent<HTMLLIElement>) => {
    if (!(k.target as HTMLElement).matches('button[aria-pressed]')) return;
    const by = k.key === 'ArrowDown' ? 1 : k.key === 'ArrowUp' ? -1 : 0;
    if (by) {
      const next = rows[i + by];
      k.preventDefault();
      if (!next) return;
      p.onPick(next);
      list.current?.querySelector<HTMLButtonElement>(`[data-mmd="${next.id}"] button[aria-pressed]`)?.focus();
    } else if (e.id === p.sel && p.onKey?.(e, k.key)) k.preventDefault();
  };

  return (
    <>
      {head(
        tabs && (
          <JumpChips
            label={t('library.filter')}
            value={f}
            options={FILTERS.map((x) => ({ value: x, label: t(x === 'all' ? 'library.all' : 'library.playable') }))}
            onPick={(v) => p.onFilter?.(v as MmdFilter)}
          />
        ),
      )}
      <ul ref={list} className={styles.list} aria-label={t('library.dances')}>
        {rows.map((e, i) => {
          const s = stateOf(e, p.current);
          const why = notBaked(s);
          const on = e.id === p.sel;
          const end = p.place?.(e);
          return (
            <li key={e.id} className={styles.row} role="group" aria-label={e.title} data-mmd={e.id} data-state={s.state} data-selected={on || undefined} onKeyDown={onKeyDown(e, i)}>
              <DarkRow
                kind="dance"
                mark={s.state === 'failed' ? 'warn' : 'play'}
                selected={on}
                onPress={() => p.onPick(e)}
                title={<span className={styles.nm} title={e.title}>{e.title}</span>}
                chips={[
                  ...(e.hasCamera ? [{ label: t('library.camera') }] : []),
                  { label: t(e.hasBgm ? 'library.music' : 'library.noMusic'), off: !e.hasBgm },
                  ...(e.hasFace ? [{ label: t('library.lipSync') }] : []),
                ]}
                label={
                  s.state === 'pending' ? (
                    <span className={styles.wait}>
                      <StateGlyph shape="ring" size={10} />
                      {why}
                    </span>
                  ) : s.state === 'failed' ? (
                    <span className={styles.why} title={why ?? undefined}>
                      {why}
                    </span>
                  ) : undefined
                }
                len={length(e.durationS)}
                {...(end?.queue != null ? { queue: end.queue } : {})}
                {...(end?.onAdd ? { onAdd: end.onAdd, addLabel: t('library.add'), ...(end.addOff != null ? { addDisabled: true, addDisabledReason: end.addOff } : {}) } : {})}
              />
              {on && p.open?.(e)}
            </li>
          );
        })}
      </ul>
    </>
  );
}
