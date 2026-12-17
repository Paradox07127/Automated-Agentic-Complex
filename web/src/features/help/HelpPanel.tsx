import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { ErrorRecordRow } from '../../bridge/logs';
import { fillKeys, stepShown } from '../../guide/engine';
import { REPLAY_GUIDE, startTour } from '../../guide/GuideLayer';
import { pageTour } from '../../guide/tours';
import { onboarding } from '../../shell/CmdPalette';
import { useSavedSettings } from '../../shell/hotkeys';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { Btn, Empty, Icon, Row, SecHead, Sheet, StatusTag, Tabs } from '../../ui';
import { FixCard } from '../fix';
import { groupEntries, MANUAL_GROUPS, manualEntry, pageEntries, type ManualEntry } from './manual';
import { ManualBody } from './ManualBody';
import styles from './HelpPanel.module.css';

/** Window event that opens the help panel on 本页. */
export const OPEN_HELP = 'endfield:help-open';

export const openHelp = (): void => void window.dispatchEvent(new Event(OPEN_HELP));

export type HelpTab = 'page' | 'manual' | 'trouble';

/** How many recent errors 排障 shows. */
const RECENT = 5;

/** The newest record of each code, newest first, at most five. */
export function recentErrors(records: readonly ErrorRecordRow[]): ErrorRecordRow[] {
  const seen = new Set<string>();
  const out: ErrorRecordRow[] = [];
  for (const r of [...records].sort((a, b) => b.at - a.at)) {
    if (seen.has(r.code)) continue;
    seen.add(r.code);
    out.push(r);
    if (out.length === RECENT) break;
  }
  return out;
}

function EntryRows({ entries, open }: { entries: readonly ManualEntry[]; open: (id: string) => void }) {
  return (
    <div className={styles.rows}>
      {entries.map((e) => (
        <Row key={e.id} height="compact" title={e.title} right={<Icon name="chev" size={14} />} data-entry={e.id} onClick={() => open(e.id)} />
      ))}
    </div>
  );
}

function PageTab({ page, open, replay, browse }: { page: string | undefined; open: (id: string) => void; replay: () => void; browse: () => void }) {
  const { t } = useTranslation('features');
  const saved = useSavedSettings();
  const tour = pageTour(page);
  const entries = pageEntries(page);
  if (!tour && entries.length === 0) return <Empty size="compact" title={t('help.pageEmpty')} action={<Btn size="sm" onClick={browse}>{t('help.browse')}</Btn>} />;
  // The tour's steps say what this page offers; a step whose target is not on the page now is left out, as the tour leaves it out.
  const steps = tour?.steps.filter(stepShown) ?? [];
  return (
    <>
      {tour && (
        <>
          <div className={styles.body}>
            <ul data-help-steps="">
              {steps.map((s) => (
                <li key={s.text}>{fillKeys(s.text, saved)}</li>
              ))}
            </ul>
          </div>
          <div className={styles.acts}>
            <Btn icon="help" onClick={replay}>
              {t('help.replay')}
            </Btn>
          </div>
        </>
      )}
      {entries.length > 0 && (
        <section className={styles.group}>
          <SecHead title={t('help.tabs.manual')} count={entries.length} />
          <EntryRows entries={entries} open={open} />
        </section>
      )}
    </>
  );
}

function EntryView({ entry, open, back, go, teach }: { entry: ManualEntry; open: (id: string) => void; back: () => void; go: (e: ManualEntry) => void; teach: (tour: string) => void }) {
  const { t } = useTranslation('features');
  const plugins = usePlugins();
  const saved = useSavedSettings();
  const on = entry.plugin ? plugins[entry.plugin] : null;
  const related = entry.related.map(manualEntry).filter((e): e is ManualEntry => e != null);
  return (
    <article className={styles.entry} data-entry-open={entry.id}>
      <div className={styles.back}>
        <Btn variant="text" size="sm" icon="back" onClick={back}>
          {t('help.back')}
        </Btn>
      </div>
      <header className={styles.head}>
        <h3 className={styles.title}>{entry.title}</h3>
        {on != null && <StatusTag state={on ? 'ok' : 'idle'} label={t(on ? 'help.on' : 'help.off')} />}
      </header>
      <ManualBody text={fillKeys(entry.body, saved)} open={open} />
      {(entry.target || entry.tour) && (
        <div className={styles.acts}>
          {entry.tour && (
            <Btn variant="primary" icon="play" onClick={() => teach(entry.tour!)}>
              {t('help.teach')}
            </Btn>
          )}
          {entry.target && (
            <Btn variant="secondary" onClick={() => go(entry)}>
              {t('help.go')}
            </Btn>
          )}
        </div>
      )}
      {related.length > 0 && (
        <div className={styles.related}>
          {related.map((r) => (
            <Btn key={r.id} size="sm" onClick={() => open(r.id)}>
              {r.title}
            </Btn>
          ))}
        </div>
      )}
    </article>
  );
}

function ManualTab({ open }: { open: (id: string) => void }) {
  return (
    <>
      {MANUAL_GROUPS.map((g) => (
        <section key={g.id} className={styles.group}>
          <SecHead title={g.label} />
          <EntryRows entries={groupEntries(g.id)} open={open} />
        </section>
      ))}
    </>
  );
}

function TroubleTab({ open, close }: { open: (id: string) => void; close: () => void }) {
  const { t } = useTranslation('features');
  const q = useQuery({ queryKey: ['diag', 'errors'], queryFn: () => getBridge().logs.errors() });
  const recent = q.data ? recentErrors(q.data.records) : [];
  return (
    <>
      <section className={styles.group}>
        <SecHead title={t('help.recent')} count={q.data ? recent.length : undefined} />
        {q.data && recent.length === 0 && <Empty size="compact" title={t('help.noErrors')} />}
        {q.isError && <Empty size="compact" title={t('help.errorsUnread')} />}
        <div className={styles.fixes}>
          {recent.map((r) => (
            <FixCard key={r.code} code={r.code} detail={[r.message, r.detail].filter(Boolean).join('\n')} onNav={close} />
          ))}
        </div>
      </section>
      <section className={styles.group}>
        <SecHead title={t('help.common')} />
        <EntryRows entries={groupEntries('trouble')} open={open} />
      </section>
    </>
  );
}

/** The main window's help: 本页 (the page's tour and entries), 手册 (docs/manual) and 排障 (recent errors with their fixes), with
 *  重新运行首次设置 under each. */
export function HelpPanel({ page }: { page: string | undefined }) {
  const { t } = useTranslation(['features', 'settings']);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<HelpTab>('page');
  const [entryId, setEntryId] = useState<string | null>(null);
  useEffect(() => {
    const onOpen = () => {
      setTab('page');
      setEntryId(null);
      setOpen(true);
    };
    window.addEventListener(OPEN_HELP, onOpen);
    return () => window.removeEventListener(OPEN_HELP, onOpen);
  }, []);
  // Another tab or entry starts at the top of the drawer's scroll.
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    let el = root.current?.parentElement;
    while (el && getComputedStyle(el).overflowY !== 'auto') el = el.parentElement;
    if (el) el.scrollTop = 0;
  }, [tab, entryId]);
  const show = (id: string) => {
    setEntryId(id);
    setTab('manual');
  };
  const replay = () => {
    setOpen(false);
    window.dispatchEvent(new Event(REPLAY_GUIDE));
  };
  const go = (e: ManualEntry) => {
    setOpen(false);
    if (e.target) navigate(e.target);
  };
  const teach = (tour: string) => {
    setOpen(false);
    startTour(tour);
  };
  const setup = () => {
    setOpen(false);
    void onboarding();
  };
  const entry = entryId ? manualEntry(entryId) : undefined;
  const tabs: Array<{ id: HelpTab; label: string }> = [
    { id: 'page', label: t('help.tabs.page') },
    { id: 'manual', label: t('help.tabs.manual') },
    { id: 'trouble', label: t('help.tabs.trouble') },
  ];
  return (
    <Sheet open={open} title={t('help.title')} width={480} onClose={() => setOpen(false)}>
      <div ref={root} className={styles.panel} data-help-tab={tab}>
        <div className={styles.tabs}>
          <Tabs label={t('help.tabsLabel')} keys={false} value={tab} tabs={tabs} onChange={(id) => setTab(id as HelpTab)} />
        </div>
        {tab === 'page' && <PageTab page={page} open={show} replay={replay} browse={() => setTab('manual')} />}
        {tab === 'manual' && (entry ? <EntryView key={entry.id} entry={entry} open={show} back={() => setEntryId(null)} go={go} teach={teach} /> : <ManualTab open={show} />)}
        {tab === 'trouble' && <TroubleTab open={show} close={() => setOpen(false)} />}
        <div className={styles.foot}>
          <Btn go onClick={setup}>
            {t('settings:rows.onb')}
          </Btn>
        </div>
      </div>
    </Sheet>
  );
}
