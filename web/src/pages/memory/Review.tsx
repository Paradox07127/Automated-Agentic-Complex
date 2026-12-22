import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import i18next, { intlLocale } from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import { keyText } from '../../bridge/platformText';
import { get, seg } from '../../bridge/agentd';
import { Btn, Empty, ErrBar, InfoTip, KV, Pill, SearchField, Skel, Spinner } from '../../ui';
import { IndexCell } from '../../ui/game';
import { useGo } from '../../shell/nav';
import cells from './Cells.module.css';
import { Frame, Note, Spacer, Text } from './Detail';
import detail from './Detail.module.css';
import { errorText } from './errors';
import { LeftCol } from './Index';
import { Block, DetailCol, DetailHead, Glyph, List, Lnk, Panel, Quote, Row, useNarrow } from './parts';
import styles from './Cols.module.css';
import { isAccessChange } from '../../data/accessReset';
import { dayKey } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';

type SourceKind = 'work_events' | 'raw';
type Metadata = Record<string, unknown>;
interface Activity {
  id: string;
  at: number;
  origin: string;
  metadata: Metadata;
  excerpt: string;
}
interface ActivityPage {
  items: Activity[];
  next_cursor: string | null;
}
interface SourceRead {
  text?: string;
  next_offset?: number | null;
  error?: { code: string };
}
interface Reference {
  observation_id: string;
  quote?: string;
  image?: boolean;
  part?: 'text' | 'tree';
}

const KEY = ['memory', 'activity'];
const SOURCE_ID = /^(?:obs|work)-[a-f0-9]{32}$/;
let dayFormat: { locale: string; format: Intl.DateTimeFormat } | null = null;
const day = (t: number) => {
  const locale = intlLocale();
  if (dayFormat?.locale !== locale) dayFormat = { locale, format: new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', weekday: 'short' }) };
  return dayFormat.format.format(t);
};
const SLICE_SECONDS = 600;
const KINDS: ReadonlyArray<{ id: SourceKind; icon: 'history' | 'eye' }> = [
  { id: 'work_events', icon: 'history' },
  { id: 'raw', icon: 'eye' },
];
/** Origin names by origin id; two are the features that read them. */
const ORIGIN = {
  work_event: 'memory:review.origin.work_event', native_ax: 'memory:review.origin.native_ax', native_ax_tree: 'memory:review.origin.native_ax_tree',
  browser: 'memory:review.origin.browser', input_event: 'memory:review.origin.input_event', selection: 'memory:review.origin.selection',
  screen_keyframe: 'memory:review.origin.screen_keyframe', local_ocr: 'plugins:screen_reading', hook: 'plugins:coding_sessions',
} as const;
const STATES = ['working', 'reading', 'comparing', 'investigating', 'blocked', 'waiting', 'interrupted', 'resumed', 'result_observed'] as const;

/** agentd answered 200 with `error`: the source expired or was excluded, so a retry cannot read it. */
class Gone extends Error {}
/** Screenshots agentd keeps (capture.py `image_size`). */
const IMAGE_TYPES = ['image/png', 'image/jpeg'];

const field = (m: Metadata, key: string) => (typeof m[key] === 'string' ? (m[key] as string) : '');
const originName = (origin: string) => (Object.hasOwn(ORIGIN, origin) ? i18next.t(ORIGIN[origin as keyof typeof ORIGIN]) : '');
const stateName = (state: string) => ((STATES as readonly string[]).includes(state) ? i18next.t(`memory:review.state.${state as (typeof STATES)[number]}`) : '');
const title = (item: Activity) => field(item.metadata, 'title') || field(item.metadata, 'app') || field(item.metadata, 'url_host') || originName(item.origin) || i18next.t('memory:review.untitled');
const kindOf = (item: Activity) => stateName(field(item.metadata, 'state')) || originName(item.origin) || i18next.t('memory:review.observed');

function eventOf(text: string): { title?: string; summary?: string; evidence?: Reference[] } | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** 回顾：她看到过的原始记录，左栏工作片段 / 原始观察，中栏按 10 分钟分段的行（回车搜索），右栏原文或证据；`reads` 为假时（屏幕感知关着）不读。 */
export function Review({ reads = true }: { reads?: boolean }) {
  const { t } = useTranslation(['memory', 'common']);
  const narrow = useNarrow();
  const [kind, setKind] = useState<SourceKind>('work_events');
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const client = useQueryClient();
  const go = useGo();
  const list = useInfiniteQuery({
    queryKey: [...KEY, kind, query],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ kind, limit: '18', query });
      if (pageParam) params.set('cursor', pageParam);
      return get<ActivityPage>(`/observation/sources?${params}`);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: reads,
  });

  useEffect(() => {
    if (!reads) return;
    return getBridge().feed.subscribe(
      (e) => {
        if (e.event === 'reset') {
          setSel(null);
          void client.resetQueries({ queryKey: KEY });
        }
        if (e.event !== 'observation') return;
        try {
          const event = JSON.parse(e.data) as { analysis_id?: string };
          // Only the lists: the open source or screenshot did not change.
          if (event.analysis_id) void client.invalidateQueries({ queryKey: KEY, predicate: (q) => KINDS.some((k) => k.id === q.queryKey[2]) });
        } catch {
          // An event with an unreadable body does not change the visible records.
        }
      },
      () => void client.invalidateQueries({ queryKey: KEY }),
    );
  }, [client, reads]);

  useEffect(() => {
    if (!reads) return;
    return getBridge().settings.onChange(({ ids }) => {
      // accessReset.ts drops the reads themselves.
      if (isAccessChange(ids)) setSel(null);
    });
  }, [reads]);

  const items = [...new Map(list.data?.pages.flatMap((p) => p.items.map((item) => [item.id, item] as const))).values()];
  const open = items.find((x) => x.id === sel) ?? (narrow ? undefined : items[0]);
  const label = t(`review.kinds.${kind}`);

  const failed = list.isError && <ErrBar message={t('review.readFailed', { reason: errorText(list.error) })} onRetry={() => void (list.isFetchNextPageError ? list.fetchNextPage() : list.refetch())} />;
  let body;
  if (list.isError && items.length === 0) body = <List>{failed}</List>;
  else if (!list.data)
    body = (
      <List>
        <Skel rows={6} height={58} />
      </List>
    );
  else if (items.length === 0)
    body = (
      <List>
        <Empty
          size="compact"
          title={query ? t('review.noMatch') : kind === 'work_events' ? t('review.noEvents') : t('review.noRaw')}
          {...(query
            ? {
                action: (
                  <Lnk
                    onClick={() => {
                      setDraft('');
                      setQuery('');
                    }}
                  >
                    {t('archive.clearFilter')}
                  </Lnk>
                ),
              }
            : {
                desc: kind === 'work_events' ? t('review.noEventsDesc') : t('review.noRawDesc'),
                action: <Btn onClick={() => go({ page: 'settings', group: 'privacy' })}>{t('review.openSettings')}</Btn>,
              })}
        />
      </List>
    );
  else
    body = (
      <List label={label}>
        {items.map((item, i) => {
          const slice = Math.floor(item.at / SLICE_SECONDS);
          const start = slice * SLICE_SECONDS * 1000;
          const head = i === 0 || Math.floor(items[i - 1]!.at / SLICE_SECONDS) !== slice;
          const summary = field(item.metadata, 'summary') || (item.origin === 'work_event' ? eventOf(item.excerpt)?.summary : item.excerpt);
          return (
            <div key={item.id} data-activity={item.id}>
              {head && (
                <h3 className={styles.slot}>
                  {day(start)} │ {formatClock(start)}–{formatClock(start + SLICE_SECONDS * 1000)}
                </h3>
              )}
              <Row
                selected={open?.id === item.id}
                lead={<time dateTime={new Date(item.at * 1000).toISOString()}>{formatClock(item.at * 1000)}</time>}
                title={title(item)}
                sub={summary ? <span className={styles.sum} title={summary}>{summary}</span> : undefined}
                end={<Pill tone="mission">{kindOf(item)}</Pill>}
                onClick={() => (setSel(item.id), setDrawer(narrow))}
              />
            </div>
          );
        })}
        {list.hasNextPage && (
          <span className={styles.more}>
            <Btn variant="secondary" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              {t('review.more')}
            </Btn>
          </span>
        )}
        {failed}
      </List>
    );

  return (
    <div className={styles.body} data-wide={!open || undefined}>
      <LeftCol label={t('review.kindCol')}>
        <div className={cells.sep} aria-hidden="true">
          Seen / Records
        </div>
        {KINDS.map((k, i) => (
          <IndexCell key={k.id} i={i} icon={<Glyph name={k.icon} />} label={t(`review.kinds.${k.id}`)} pressed={kind === k.id} onClick={() => (setKind(k.id), setSel(null), setDrawer(false))} />
        ))}
      </LeftCol>
      <section className={styles.ccol} aria-label={t('common:nav.recap')}>
        <div className={styles.crow}>
          <span className={styles.search}>
            <SearchField
              value={draft}
              label={t('review.search')}
              placeholder={t('review.searchPlaceholder')}
              shortcut={keyText('⌘F')}
              maxLength={500}
              onChange={(v) => {
                setDraft(v);
                if (!v) setQuery('');
              }}
              onSubmit={(v) => setQuery(v.trim())}
            />
          </span>
          <InfoTip>{t('review.expiryTip')}</InfoTip>
          <span className={styles.sp} />
          <Btn loading={list.isRefetching} onClick={() => void list.refetch()}>
            {t('review.refresh')}
          </Btn>
        </div>
        <Panel>{body}</Panel>
      </section>
      {open && (
        <DetailCol narrow={narrow} open={drawer} label={t('review.detailLabel')} onClose={() => setDrawer(false)}>
          <ActivityDetail key={open.id} item={open} onBrief={() => go({ page: 'overview', tab: 'tm', date: dayKey(open.at * 1000) })} {...(narrow ? { onClose: () => setDrawer(false) } : {})} />
        </DetailCol>
      )}
    </div>
  );
}

/** A record's text, or a work event's summary and its evidence; each piece of evidence opens in place, 返回片段 goes back. */
function ActivityDetail({ item, onBrief, onClose }: { item: Activity; onBrief: () => void; onClose?: () => void }) {
  const { t } = useTranslation('memory');
  const [source, setSource] = useState<Reference>({ observation_id: item.id, ...(item.origin === 'screen_keyframe' ? { image: true } : {}) });
  const target = source.observation_id;
  const original = target === item.id;
  const top = useRef<HTMLDivElement>(null);
  const choose = (value: Reference) => {
    setSource(value);
    top.current?.focus();
  };
  const read = useInfiniteQuery({
    queryKey: [...KEY, 'source', target, source.part ?? 'text'],
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const chars = target.startsWith('work-') ? 64000 : 8000;
      const reply = await get<SourceRead>(`/observation/sources/${seg(target)}?offset=${pageParam}&max_chars=${chars}&part=${source.part === 'tree' ? 'tree' : 'text'}`);
      if (reply.error) throw new Gone(i18next.t('memory:review.sourceGone'));
      return reply;
    },
    getNextPageParam: (last) => last.next_offset ?? undefined,
    gcTime: 0,
    enabled: !source.image,
  });
  const image = useQuery({
    queryKey: [...KEY, 'image', target],
    enabled: source.image === true,
    gcTime: 0,
    queryFn: async () => {
      const reply = await get<{ content?: Array<{ mimeType: string; data: string }> }>(`/observation/sources/${seg(target)}/image`);
      const entry = reply.content?.find((x) => IMAGE_TYPES.includes(x.mimeType));
      if (!entry?.data || entry.data.length > 6 * 1024 * 1024) throw new Gone(i18next.t('memory:review.imageGone'));
      return `data:${entry.mimeType};base64,${entry.data}`;
    },
  });
  const text = read.data?.pages.map((p) => p.text ?? '').join('') ?? '';
  const event = original && item.origin === 'work_event' ? eventOf(text) : null;
  const error = source.image ? image.error : read.error;
  const evidence = (Array.isArray(event?.evidence) ? event.evidence : []).filter((entry) => typeof entry?.observation_id === 'string' && SOURCE_ID.test(entry.observation_id));
  const at = item.at * 1000;
  const foot = (
    <>
      {!original && (
        <Btn variant="secondary" onClick={() => choose({ observation_id: item.id })}>
          {t('review.back')}
        </Btn>
      )}
      <Spacer />
      <InfoTip>{t('review.briefNote')}</InfoTip>
      <Lnk onClick={onBrief}>{t('review.toBrief')}</Lnk>
    </>
  );
  return (
    <Frame id={item.id} head={<DetailHead title={original ? title(item) : t('review.evidenceTitle')} micro={`${item.origin === 'work_event' ? 'Event' : 'Raw'} / ${formatClock(at)}`} {...(onClose ? { onClose } : {})} />} foot={foot}>
      <div ref={top} tabIndex={-1}>
        <KV
          look="row"
          items={[
            {
              key: t('review.time'),
              value: (
                <span className="num">
                  {day(at)} │ {formatClock(at)}
                </span>
              ),
            },
            { key: t('review.type'), value: original ? kindOf(item) : source.image ? t('review.rawImage') : source.part === 'tree' ? t('review.rawTree') : t('review.rawText') },
          ]}
        />
      </div>
      {(source.image ? image.isPending : read.isPending) && <Text><Spinner label={t('review.reading')} /> {t('review.readingText')}</Text>}
      {error &&
        (error instanceof Gone ? <ErrBar message={error.message} /> : <ErrBar message={errorText(error)} onRetry={() => void (source.image ? image.refetch() : read.refetch())} />)}
      {(source.image ? image.isError : read.isError && !read.isFetchNextPageError) ? null : source.image ? (
        image.data && <img className={detail.image} src={image.data} alt={t('review.imageAlt')} />
      ) : event ? (
        <>
          {event.summary && <Text>{unmasked(event.summary)}</Text>}
          <Block title={t('review.evidence')}>
            {evidence.length === 0 && <Note>{t('review.noEvidence')}</Note>}
            {evidence.map((entry, index) => (
              <Quote key={`${entry.observation_id}-${index}`} meta={<Lnk onClick={() => choose(entry)}>{t('review.viewEvidence', { n: index + 1 })}</Lnk>}>
                {typeof entry.quote === 'string' ? t('source.quote', { quote: entry.quote }) : t('review.noQuote')}
              </Quote>
            ))}
          </Block>
        </>
      ) : (
        text && (
          <Block title={t('review.raw')}>
            <pre className={detail.raw} data-selectable="">
              {text}
            </pre>
          </Block>
        )
      )}
      {read.hasNextPage && (
        <span>
          <Btn variant="secondary" loading={read.isFetchingNextPage} onClick={() => void read.fetchNextPage()}>
            {t('review.continue')}
          </Btn>
        </span>
      )}
    </Frame>
  );
}
