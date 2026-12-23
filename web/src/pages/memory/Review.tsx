import { useEffect, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import i18next, { intlLocale } from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import { keyText } from '../../bridge/platformText';
import { get, seg } from '../../bridge/agentd';
import type { ObservationSourcesResponse } from '../../bridge/agentd-routes.generated';
import { Btn, Empty, ErrBar, InfoTip, KV, Pill, SearchField, Skel, Spinner } from '../../ui';
import { IndexCell } from '../../ui/game';
import { navigate as go } from '../../shell/nav';
import { Frame, Spacer, Text } from './Detail';
import detail from './Detail.module.css';
import { errorText } from '../../features/error/recordError';
import { LeftCol } from './Index';
import { Block, DetailCol, DetailHead, Glyph, List, Lnk, Panel, Row, useNarrow } from './parts';
import styles from './Cols.module.css';
import { NowGuess } from './NowGuess';
import { isAccessChange } from '../../data/accessReset';
import { dayKey } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';

type SourceKind = 'summaries' | 'raw';
type Activity = ObservationSourcesResponse['items'][number];
interface SourceRead {
  text?: string;
  next_offset?: number | null;
  error?: { code: string };
}

const KEY = ['memory', 'activity'];
const day = (t: number) => new Date(t).toLocaleDateString(intlLocale(), { month: 'long', day: 'numeric', weekday: 'short' });
const SLICE_SECONDS = 600;
const KINDS: ReadonlyArray<{ id: SourceKind; icon: 'history' | 'eye' }> = [
  { id: 'summaries', icon: 'history' },
  { id: 'raw', icon: 'eye' },
];
const ORIGIN = {
  timeline_summary: 'memory:review.origin.timeline_summary', native_ax: 'memory:review.origin.native_ax', native_ax_tree: 'memory:review.origin.native_ax_tree',
  browser: 'memory:review.origin.browser', input_event: 'memory:review.origin.input_event', selection: 'memory:review.origin.selection',
  screen_keyframe: 'memory:review.origin.screen_keyframe', local_ocr: 'plugins:screen_reading', hook: 'plugins:coding_sessions',
} as const;

/** agentd answered 200 with `error`: the source expired or was excluded, so a retry cannot read it. */
class Gone extends Error {}

const field = ({ metadata: m }: Activity, key: string) => (typeof m[key] === 'string' ? m[key] : '');
const originName = (origin: string) => (Object.hasOwn(ORIGIN, origin) ? i18next.t(ORIGIN[origin as keyof typeof ORIGIN]) : '');
const title = (item: Activity) => field(item, 'title') || field(item, 'app') || field(item, 'url_host') || originName(item.origin) || i18next.t('memory:review.untitled');
const kindOf = (item: Activity) => originName(item.origin) || i18next.t('memory:review.observed');

export function Review({ reads = true }: { reads?: boolean }) {
  const { t } = useTranslation(['memory', 'common']);
  const narrow = useNarrow();
  const [kind, setKind] = useState<SourceKind>('summaries');
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const client = useQueryClient();
  const list = useInfiniteQuery({
    queryKey: [...KEY, kind, query],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ kind, limit: '18', query });
      if (pageParam) params.set('cursor', pageParam);
      return get<ObservationSourcesResponse>(`/observation/sources?${params}`);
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
        // Only the lists: the open source or screenshot did not change.
        if (e.event === 'observation' && (JSON.parse(e.data) as { analysis_id?: string }).analysis_id)
          void client.invalidateQueries({ queryKey: KEY, predicate: (q) => KINDS.some((k) => k.id === q.queryKey[2]) });
      },
      () => void client.invalidateQueries({ queryKey: KEY }),
    );
  }, [client, reads]);

  useEffect(() => {
    if (!reads) return;
    return getBridge().settings.onChange(({ ids }) => {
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
          title={query ? t('review.noMatch') : kind === 'summaries' ? t('review.noEvents') : t('review.noRaw')}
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
                desc: kind === 'summaries' ? t('review.noEventsDesc') : t('review.noRawDesc'),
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
                sub={item.excerpt ? <span className={styles.sum} title={item.excerpt}>{item.excerpt}</span> : undefined}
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
        <div className={styles.sep} aria-hidden="true">
          Seen / Records
        </div>
        {KINDS.map((k, i) => (
          <IndexCell key={k.id} i={i} icon={<Glyph name={k.icon} />} label={t(`review.kinds.${k.id}`)} pressed={kind === k.id} onClick={() => (setKind(k.id), setSel(null), setDrawer(false))} />
        ))}
        {reads && <NowGuess />}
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

function ActivityDetail({ item, onBrief, onClose }: { item: Activity; onBrief: () => void; onClose?: () => void }) {
  const { t } = useTranslation('memory');
  const picture = item.origin === 'screen_keyframe';
  const read = useInfiniteQuery({
    queryKey: [...KEY, 'source', item.id],
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const reply = await get<SourceRead>(`/observation/sources/${seg(item.id)}?offset=${pageParam}&max_chars=8000`);
      if (reply.error) throw new Gone(i18next.t('memory:review.sourceGone'));
      return reply;
    },
    getNextPageParam: (last) => last.next_offset ?? undefined,
    gcTime: 0,
    enabled: !picture,
  });
  const image = useQuery({
    queryKey: [...KEY, 'image', item.id],
    enabled: picture,
    gcTime: 0,
    queryFn: async () => {
      const reply = await get<{ content?: Array<{ mimeType: string; data: string }> }>(`/observation/sources/${seg(item.id)}/image`);
      const entry = reply.content?.[0];
      if (!entry) throw new Gone(i18next.t('memory:review.imageGone'));
      return `data:${entry.mimeType};base64,${entry.data}`;
    },
  });
  const text = read.data?.pages.map((p) => p.text).join('') ?? '';
  const summary = item.origin === 'timeline_summary';
  const error = picture ? image.error : read.error;
  const at = item.at * 1000;
  const foot = (
    <>
      <Spacer />
      <InfoTip>{t('review.briefNote')}</InfoTip>
      <Lnk onClick={onBrief}>{t('review.toBrief')}</Lnk>
    </>
  );
  return (
    <Frame id={item.id} head={<DetailHead title={title(item)} micro={`${summary ? 'Event' : 'Raw'} / ${formatClock(at)}`} {...(onClose ? { onClose } : {})} />} foot={foot}>
      <KV
        items={[
          {
            key: t('review.time'),
            value: (
              <span className="num">
                {day(at)} │ {formatClock(at)}
              </span>
            ),
          },
          { key: t('review.type'), value: kindOf(item) },
        ]}
      />
      {(picture ? image.isPending : read.isPending) && <Text><Spinner label={t('review.reading')} /> {t('review.readingText')}</Text>}
      {error &&
        (error instanceof Gone ? <ErrBar message={error.message} /> : <ErrBar message={errorText(error)} onRetry={() => void (picture ? image.refetch() : read.refetch())} />)}
      {(picture ? image.isError : read.isError && !read.isFetchNextPageError) ? null : picture ? (
        image.data && <img className={detail.image} src={image.data} alt={t('review.imageAlt')} />
      ) : summary ? (
        <Text>{unmasked(text)}</Text>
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
