import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import type { Fact } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { Btn, KV, Menu, Pill, TextArea, useGameClip } from '../../ui';
import { useDevMode } from '../../shell/devMode';
import { useEvidence, type Evidence } from './data';
import { catLabel, factText, howText, SRC, ymd } from './model';
import { Block, DetailHead, Lnk, Quote, SrcMark } from './parts';
import styles from './Detail.module.css';
import parts from './parts.module.css';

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
        {ev.quote ? t('source.quote', { quote: ev.quote }) : t('source.noQuote')}
      </Quote>
    );
  return (
    <Quote
      meta={
        <>
          <span className="num">{ev.when}</span>
          {ev.episode && <Lnk onClick={() => onJump(ev)}>{t('source.viewBrief')}</Lnk>}
        </>
      }
    >
      {t('source.obsSummary', { title: ev.episode?.title ?? t('source.obsFallback') })}
      {ev.episode?.apps && <span className={styles.apps}>{ev.episode.apps}</span>}
    </Quote>
  );
}

export function Frame({ head, foot, children }: { head: ReactNode; foot?: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.wikiItemIn, ref, { autoplay: true });
  return (
    <div ref={ref} className={`${parts.pn} ${styles.det}`} data-theme="dark" data-g="item">
      {head}
      <div className={styles.body} data-g="itemBody">
        {children}
      </div>
      {foot != null && <div className={styles.foot}>{foot}</div>}
    </div>
  );
}

export const Text = ({ children }: { children: ReactNode }) => <p className={styles.text}>{children}</p>;
export const Note = ({ children }: { children: ReactNode }) => <span className={styles.note}>{children}</span>;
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
  /** False while agentd is gone: nothing here can be changed. */
  interactive: boolean;
  onEdit: (on: boolean) => void;
  /** Writes text over `from`, the version the edit started from; resolves true when agentd took it. */
  onSave: (text: string, from: Fact) => Promise<boolean>;
  onDelete: () => void;
  onQuiet: (on: boolean) => void;
  onJump: (ev: Evidence) => void;
  onClose?: () => void;
}

export function Detail({ fact: f, now, editing, interactive, onEdit, onSave, onDelete, onQuiet, onJump, onClose }: DetailProps) {
  const { t } = useTranslation(['memory', 'common']);
  const [draft, setDraft] = useState(f.text);
  // The version the edit started from: a newer one read meanwhile is not silently written over.
  const [base, setBase] = useState(f);
  const [saving, setSaving] = useState(false);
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
  const off = { disabled: !interactive, reason: t('archive.off') };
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
        </>
      ) : (
        <>
          <Btn size="md" disabled={!interactive} disabledReason={t('archive.off')} onClick={() => onEdit(true)}>
            {t('detail.edit')}
          </Btn>
          <Menu
            label={t('detail.more')}
            icon="more"
            items={[
              { kind: 'item', label: f.quiet ? t('detail.unquiet') : t('tag.quiet'), ...off, onSelect: () => onQuiet(!f.quiet) },
              { kind: 'sep' },
              { kind: 'item', label: t('common:actions.delete'), danger: true, ...off, onSelect: onDelete },
            ]}
          />
        </>
      )}
    </>
  );
  return (
    <Frame head={<DetailHead title={catLabel(f)} micro={dev ? f.id.slice(0, 6) : undefined} {...(onClose ? { onClose } : {})} />} foot={foot}>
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
        {f.quiet && (
          <div className={styles.tags}>
            <Pill tone="mission">{t('tag.quiet')}</Pill>
          </div>
        )}
        <KV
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
          ]}
        />
        <Note>{howText(f)}</Note>
        <Block title={t('detail.evidence')}>
          <Source fact={f} now={now} onJump={onJump} />
        </Block>
    </Frame>
  );
}
