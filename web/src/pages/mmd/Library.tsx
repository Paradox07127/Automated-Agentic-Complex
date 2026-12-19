import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MmdEntry, MmdListResult } from '../../bridge';
import { Empty, IconBtn, InfoTip, Pill, SecHead, Skel, Spinner } from '../../ui';
import { DarkRow, GameSeg, StatusLamp, WhiteCapsule } from '../../ui/game';
import { motionImportReason } from '../../features/character/labels';
import i18next from '../../i18n';
import styles from './Library.module.css';

export type MmdState = MmdEntry['characters'][number];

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
export const filtered = (entries: MmdEntry[], current: string, f: MmdFilter, query = '') => {
  const q = query.trim().toLowerCase();
  const tab = f === 'all' || !counts(entries, current).tabs ? entries : entries.filter((e) => stateOf(e, current).state === 'baked');
  return q ? tab.filter((e) => [e.title, e.role, e.project].some((x) => x?.toLowerCase().includes(q))) : tab;
};

export interface LibraryProps {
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
  /** A row's right end: its place in her list, its ＋, or nothing. */
  slot?: (e: MmdEntry) => ReactNode;
  /** A key the selected row does not handle itself (Enter, ＋, F2, Delete). */
  onKey?: (e: MmdEntry, key: string) => boolean;
  /** What opens under the selected row (its inspector). */
  open?: (e: MmdEntry) => ReactNode;
  /** The heading's right end, after the filter: the page's 导入 MMD…. */
  action?: ReactNode;
  /** Between the heading and the rows: the page's search and its status strip. */
  under?: ReactNode;
}

const two = (n: number) => String(n).padStart(2, '0');

/** m:ss of a dance's length. */
export const length = (s: number) => {
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${two(t % 60)}`;
};

/** 读取失败：失败灯和原因，下面「重试」。MMD 页的每个读失败条都用它。 */
export function ReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  return (
    <div className={styles.err} role="alert">
      <StatusLamp onDark wrap state="failed" label={message} />
      <WhiteCapsule label={t('common:actions.retry')} icon="refresh" onClick={onRetry} />
    </div>
  );
}

/** 舞曲库：「所有角色共用」标题和数目（右边 全部 / 可播放 和页面给的导入键），每支舞一条深色行：▶、名字、镜头 / 音乐 / 口型标签、待同步、时长、行尾 ＋ 或演出列表序号；选中的行下面展开它的检查器。 */
export function Library(p: LibraryProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const list = useRef<HTMLUListElement>(null);
  const d = p.data;
  const head = (filter?: ReactNode) => (
    <>
      <SecHead
        title={t('library.shared')}
        {...(d?.ok && d.entries.length > 0 ? { count: d.entries.length } : {})}
        right={
          (filter || p.action) && (
            <span className={styles.head}>
              {filter}
              {p.action}
            </span>
          )
        }
      />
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
        {head()}
        <Empty icon="upload" size="compact" title={t('library.emptyTitle')} desc={<InfoTip>{t('library.emptyDesc')}</InfoTip>} />
      </>
    );

  const { tabs } = counts(d.entries, p.current);
  const f = tabs ? (p.filter ?? 'all') : 'all';
  const rows = filtered(d.entries, p.current, f, p.query);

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
          <GameSeg
            size="compact"
            label={t('library.filter')}
            value={f}
            options={FILTERS.map((x) => ({ value: x, label: t(x === 'all' ? 'library.all' : 'library.playable') }))}
            onChange={(v) => p.onFilter?.(v as MmdFilter)}
          />
        ),
      )}
      <ul ref={list} className={styles.list} aria-label={t('library.dances')}>
        {rows.map((e, i) => {
          const s = stateOf(e, p.current);
          const why = notBaked(s);
          const on = e.id === p.sel;
          return (
            <li key={e.id} className={styles.row} role="group" aria-label={e.title} data-mmd={e.id} data-state={s.state} data-selected={on || undefined} onKeyDown={onKeyDown(e, i)}>
              <DarkRow
                mark={s.state === 'failed' ? 'warn' : 'play'}
                selected={on}
                onPress={() => p.onPick(e)}
                title={
                  <span className={styles.one} data-theme="dark">
                    <span className={styles.nm}>{e.title}</span>
                    {e.role != null && <Pill tone="neutral">{e.role}</Pill>}
                    {e.hasCamera && <Pill tone="neutral">{t('library.camera')}</Pill>}
                    {e.hasBgm ? (
                      <Pill tone="neutral">{t('library.music')}</Pill>
                    ) : (
                      <Pill tone="neutral" dashed>
                        {t('library.noMusic')}
                      </Pill>
                    )}
                    {e.hasFace && <Pill tone="neutral">{t('library.lipSync')}</Pill>}
                    {s.state === 'failed' && <span className={styles.why}>{why}</span>}
                  </span>
                }
                end={
                  <>
                    {s.state === 'pending' && (
                      <span className={styles.wait}>
                        <Spinner />
                        {why}
                      </span>
                    )}
                    <span className={styles.dur}>{length(e.durationS)}</span>
                    {p.slot && <span className={styles.q}>{p.slot(e)}</span>}
                  </>
                }
              />
              {on && p.open?.(e)}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** ＋ at a row's end: puts the dance at the end of her list. */
export function AddKey({ off, onAdd }: { off: string | null; onAdd: () => void }) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  return <IconBtn icon="plus" label={t('library.add')} shape="round" disabled={off != null} disabledReason={off ?? undefined} onClick={onAdd} />;
}

/** Her list's place of a dance in its row: yellow and not a control. */
export function InList({ n }: { n: number }) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  return (
    <span className={styles.inq} title={t('library.inList', { n })}>
      {two(n)}
    </span>
  );
}
