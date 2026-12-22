import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import type { Fact } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { DAY } from '../../domain/units';
import { Btn, Fold, KV, Menu, Pill, TextArea, useGameClip } from '../../ui';
import { useDevMode } from '../../shell/devMode';
import { useEvidence, type Evidence } from './data';
import { errorText } from './errors';
import { unmasked } from '../../i18n/unmask';
import { byText, catName, catOf, CATS, factText, howText, isDormant, recentText, SRC, stamp, sum, useSpark, ymd } from './model';
import { Block, DetailHead, Lnk, Quote, SrcMark } from './parts';
import { useVersions } from './useFacts';
import styles from './Detail.module.css';
import parts from './parts.module.css';

/** 她用到它: a 14-day ruler, one tick per day with uses (a count when more than one), today a yellow line. */
function UseAxis({ spark, now }: { spark: number[]; now: number }) {
  const { t } = useTranslation('memory');
  const at = (i: number) => `${((i + 0.5) / 14) * 100}%`;
  const day = (i: number) => new Date(now - (13 - i) * DAY);
  const label = (d: Date) => `${d.getMonth() + 1}.${d.getDate()}`;
  return (
    <div className={styles.ax} role="img" aria-label={t('detail.axisLabel', { count: sum(spark) })}>
      <div className={styles.trk} />
      {spark.map((n, i) =>
        n > 0 ? (
          <i key={i} className={styles.tick} style={{ left: at(i) }}>
            {n > 1 && <b className="num">{n}</b>}
          </i>
        ) : null,
      )}
      <i className={styles.now} style={{ left: at(13) }} />
      <div className={styles.rl} aria-hidden="true">
        <span className="num" style={{ left: at(0) }}>
          {label(day(0))}
        </span>
        <span className="num" style={{ left: at(7) }}>
          {label(day(7))}
        </span>
        <span style={{ left: at(13) }}>{t('day.today')}</span>
      </div>
    </div>
  );
}

/** 出处: the chat line it was read from, or the episode she saw; nothing at all means the user added it here. */
function Source({ fact, now, onJump }: { fact: Fact; now: number; onJump: (ev: Evidence) => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const { ev, pending, error } = useEvidence(fact, now);
  if (pending) return <Quote>{t('common:status.loading')}</Quote>;
  if (error) return <Quote>{t('source.loadFailed')}</Quote>;
  if (!ev) return <Quote>{t('source.manual')}</Quote>;
  if (ev.k === 'chat')
    return (
      <Quote
        meta={
          <>
            <Trans t={t} i18nKey="source.chatMeta" values={{ when: ev.when }} components={{ num: <span className="num" /> }} />
            <Lnk onClick={() => onJump(ev)}>{t('source.viewChat')}</Lnk>
          </>
        }
      >
        {ev.quote ? t('source.quote', { quote: ev.quote }) : ev.missing}
      </Quote>
    );
  return (
    <Quote
      meta={
        <>
          <span className="num">{ev.when}</span>
          <Lnk onClick={() => onJump(ev)}>{t('source.viewBrief')}</Lnk>
        </>
      }
    >
      {t('source.obsSummary', { title: ev.title ?? t('source.obsFallback') })}
      {ev.quote && <span className={styles.apps}>{ev.quote}</span>}
    </Quote>
  );
}

/** A detail panel: title bar, a scrolling body and a foot bar; the projects and review details use it as well. wikiItemIn plays as it mounts. */
export function Frame({ head, foot, children, id }: { head: ReactNode; foot?: ReactNode; children: ReactNode; id?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.wikiItemIn, ref, { autoplay: true });
  return (
    <div ref={ref} className={`${parts.pn} ${styles.det}`} data-theme="dark" data-detail={id} data-g="item">
      {head}
      <div className={styles.body} data-g="itemBody">
        {children}
      </div>
      {foot != null && <div className={styles.foot}>{foot}</div>}
    </div>
  );
}

/** A line of text in a detail body. */
export const Text = ({ children }: { children: ReactNode }) => <p className={styles.text}>{children}</p>;
/** A short grey note in a detail body or foot. */
export const Note = ({ children }: { children: ReactNode }) => <span className={styles.note}>{children}</span>;
/** One dated line in a detail list (a use, a session): date, what, an optional jump. */
export const Line = ({ at, children, end }: { at: string; children: ReactNode; end?: ReactNode }) => (
  <div className={styles.use}>
    <span className="num">{at}</span>
    <span>{children}</span>
    {end}
  </div>
);
export const Lines = ({ children }: { children: ReactNode }) => <div className={styles.uses}>{children}</div>;
export const Spacer = () => <span className={styles.sp} />;

interface DetailProps {
  fact: Fact;
  now: number;
  editing: boolean;
  onEdit: (on: boolean) => void;
  /** Writes text over `from`, the version the edit started from; resolves true when agentd took it. */
  onSave: (text: string, from: Fact) => Promise<boolean>;
  onDelete: () => void;
  onMark: (mark: 'locked' | 'quiet', on: boolean) => void;
  onJump: (ev: Evidence) => void;
  /** The drawer's close button; absent in the wide column. */
  onClose?: () => void;
}

/**
 * 这条记忆：标题条（编号只在开发者模式）、正文（修改时是文本框）、来源、记下时间和近 14 天用到几次、出处，
 * 用到明细和版本历史收在一个默认收起的折叠行里；底部修改，⋯ 里是锁定、不再提及和删除。
 */
export function Detail({ fact: f, now, editing, onEdit, onSave, onDelete, onMark, onJump, onClose }: DetailProps) {
  const { t } = useTranslation(['memory', 'common']);
  const [draft, setDraft] = useState(f.text);
  // The version the edit started from: a newer one read meanwhile is not silently written over.
  const [base, setBase] = useState(f);
  const [saving, setSaving] = useState(false);
  // Each edit starts from the stored text, also when Enter on the list opened it.
  const [was, setWas] = useState(editing);
  if (was !== editing) {
    setWas(editing);
    if (editing) {
      setDraft(f.text);
      setBase(f);
    }
  }
  const typed = useRef(draft);
  typed.current = draft;
  // onEdit is the archive's one editing switch: a save that returns after another memory opened must leave it alone.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  // The version 恢复 is writing back, shown in place of its link until agentd answers.
  const [restoring, setRestoring] = useState<number | null>(null);
  const cat = CATS.find((c) => c.id === catOf(f));
  const spark = useSpark(f, now);
  const versionsRead = useVersions(f);
  const versions = versionsRead.data;
  const history = versions != null && versions.length > 1;
  const recent = recentText(f, now);
  const dev = useDevMode();
  const save = () => {
    const sent = draft;
    const text = sent.trim();
    if (!text || saving) return;
    setSaving(true);
    void onSave(text, base).then((ok) => {
      setSaving(false);
      if (!ok || !live.current) return;
      // Text typed while the save ran stays in the editor, now over the version just written.
      if (typed.current === sent) onEdit(false);
      else setBase({ ...base, text, version: base.version + 1 });
    });
  };
  const reload = () => {
    setDraft(f.text);
    setBase(f);
  };
  const foot = (
    <>
      {editing ? (
        <>
          <Btn size="md" variant="secondary" onClick={() => onEdit(false)}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn size="md" loading={saving} disabled={!draft.trim()} disabledReason={t('contentEmpty')} onClick={save}>
            {t('common:actions.save')}
          </Btn>
          <Note>{t('detail.editKeys')}</Note>
        </>
      ) : (
        <>
          <Btn size="md" onClick={() => onEdit(true)}>
            {t('detail.edit')}
          </Btn>
          <Menu
            label={t('detail.more')}
            icon="more"
            items={[
              { kind: 'item', label: f.locked ? t('detail.unlock') : t('detail.lock'), onSelect: () => onMark('locked', !f.locked) },
              { kind: 'item', label: f.quiet ? t('detail.unquiet') : t('tag.quiet'), onSelect: () => onMark('quiet', !f.quiet) },
              { kind: 'sep' },
              { kind: 'item', label: t('common:actions.delete'), danger: true, onSelect: onDelete },
            ]}
          />
        </>
      )}
    </>
  );
  return (
    <Frame id={f.id} head={<DetailHead title={cat ? catName(cat.id) : ''} micro={dev ? `${cat?.en ?? ''} / ${f.id.slice(0, 6)}` : (cat?.en ?? '')} {...(onClose ? { onClose } : {})} />} foot={foot}>
        {editing && base.version !== f.version && (
          <Note>
            {t('detail.updatedElsewhere', { text: factText(f) })} <Lnk onClick={reload}>{t('detail.loadLatest')}</Lnk>
          </Note>
        )}
        {editing ? (
          <TextArea
            label={t('detail.editLabel')}
            value={draft}
            maxLength={500}
            rows={3}
            autoFocus
            onChange={setDraft}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                save();
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                onEdit(false);
              }
            }}
          />
        ) : (
          <p className={styles.big} data-selectable="">
            {factText(f)}
          </p>
        )}
        {(isDormant(f) || f.locked || f.quiet) && (
          <div className={styles.tags}>
            {f.locked && <Pill tone="mission">{t('tag.locked')}</Pill>}
            {f.quiet && <Pill tone="mission">{t('tag.quiet')}</Pill>}
            {isDormant(f) && <Pill>{t('tag.dormant')}</Pill>}
          </div>
        )}
        <KV
          look="row"
          items={[
            {
              key: t('detail.source'),
              value: (
                <>
                  <SrcMark src={f.source} /> {SRC[f.source].full}
                </>
              ),
            },
            {
              key: t('detail.recordedAt'),
              value: (
                <span className="num">
                  {ymd(f.recorded_at)} {formatClock(f.recorded_at)}
                </span>
              ),
            },
            {
              key: t('detail.usage'),
              value:
                recent != null || (f.uses.length > 0 && !isDormant(f)) ? (
                  <Trans t={t} i18nKey="archive.uses" count={Number.parseInt(recent ?? '0', 10)} values={{ n: recent ?? 0 }} components={{ num: <span className="num" /> }} />
                ) : isDormant(f) ? (
                  t('detail.dormantNote')
                ) : (
                  t('detail.neverUsed')
                ),
            },
          ]}
        />
        <Note>{howText(f)}</Note>
        <Block title={t('detail.evidence')}>
          <Source fact={f} now={now} onJump={onJump} />
        </Block>
        {(f.uses.length > 0 || history || versionsRead.isError) && (
          <Fold label={t('detail.history')}>
            {f.uses.length > 0 && (
              <Block title={t('detail.uses')}>
                <UseAxis spark={spark} now={now} />
                <Lines>
                  {f.uses.slice(0, 3).map((u) => (
                    <Line key={`${u.line_id}-${u.at}`} at={stamp(u.at, now)}>
                      {t(`detail.use.${u.how}`)}
                    </Line>
                  ))}
                </Lines>
              </Block>
            )}
            {versionsRead.isError && !history && (
              <Block title={t('detail.versions')}>
                <Note>{t('detail.versionsFailed', { reason: errorText(versionsRead.error) })}</Note>
              </Block>
            )}
            {history && (
              <Block
                title={t('detail.versions')}
                note={<Trans t={t} i18nKey="detail.versionCount" count={versions.length} components={{ num: <span className="num" /> }} />}
              >
                <Lines>
                  {versions.toReversed().map((v) => (
                    <Line
                      key={v.version}
                      at={v.by ? `${stamp(v.at * 1000, now)} │ ${byText(v.by)}` : stamp(v.at * 1000, now)}
                      end={
                        v.version === f.version ? (
                          <Note>{t('detail.current')}</Note>
                        ) : restoring === v.version ? (
                          <Note>{t('detail.restoring')}</Note>
                        ) : (
                          v.text !== f.text && (
                            <Lnk
                              onClick={() => {
                                if (saving) return;
                                setSaving(true);
                                setRestoring(v.version);
                                void onSave(v.text, f).finally(() => {
                                  setSaving(false);
                                  setRestoring(null);
                                });
                              }}
                            >
                              {t('detail.restore')}
                            </Lnk>
                          )
                        )
                      }
                    >
                      {unmasked(v.text)}
                    </Line>
                  ))}
                </Lines>
              </Block>
            )}
          </Fold>
        )}
    </Frame>
  );
}
