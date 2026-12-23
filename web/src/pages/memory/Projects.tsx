import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import { get } from '../../bridge/agentd';
import type { MemoryProjectsResponse, MemorySessionsResponse } from '../../bridge/agentd-routes.generated';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { secToMs } from '../../domain/units';
import { keyText } from '../../bridge/platformText';
import { Empty, ErrBar, SearchField, Skel } from '../../ui';
import { Frame, Line, Lines, Note, Text } from './Detail';
import detail from './Detail.module.css';
import { errorText } from '../../features/error/recordError';
import { ymd } from './model';
import { Block, DetailCol, DetailHead, List, Lnk, Panel, Row, Glyph, useNarrow } from './parts';
import styles from './Cols.module.css';

type Project = MemoryProjectsResponse['projects'][number];

/** Sessions outside any project share the entry without a name. */
const nameOf = (t: TFunction<['memory', 'common']>, p: Project) => p.project || t('projects.unnamed');

interface ProjectsProps {
  projects: Project[] | undefined;
  error: string | null;
  onRetry: () => void;
  initialQ: string;
  /** Opens a session's summary on the briefing of its day; `at` is its start, epoch ms. */
  onSession: (id: string, at: number) => void;
}

export function Projects({ projects, error, onRetry, initialQ, onSession }: ProjectsProps) {
  const { t } = useTranslation(['memory', 'common']);
  const narrow = useNarrow();
  const [q, setQ] = useState(initialQ);
  const [sel, setSel] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const all = projects ?? [];
  const needle = q.trim().toLowerCase();
  const shown = all.filter((x) => [nameOf(t, x), ...x.next_steps, ...x.days.map((d) => d.summary)].join(' ').toLowerCase().includes(needle));
  const open = shown.find((x) => x.project === sel) ?? (narrow ? undefined : shown[0]);

  let list;
  if (error != null) list = <List><ErrBar message={t('projects.readFailed', { reason: error })} onRetry={onRetry} /></List>;
  else if (projects == null)
    list = (
      <List>
        <Skel rows={6} height={58} />
      </List>
    );
  else if (projects.length === 0) list = <List><Empty size="compact" title={t('projects.none')} /></List>;
  else if (shown.length === 0) list = <List><Empty inline title={t('projects.noMatch')} action={<Lnk onClick={() => setQ('')}>{t('archive.clearFilter')}</Lnk>} /></List>;
  else
    list = (
      <List label={t('common:nav.projects')}>
        {shown.map((p) => (
          <div key={p.project} data-project={p.project}>
            <Row
              selected={open?.project === p.project}
              lead={<Glyph name="folder" size={18} />}
              title={
                <>
                  <span className={detail.code} aria-hidden="true">
                    {`00.1${String(all.indexOf(p) + 1).padStart(2, '0')}`}
                  </span>
                  {nameOf(t, p)}
                </>
              }
              sub={
                <>
                  <span className="num">{ymd(secToMs(p.last_at))}</span>
                  <span>
                    <Trans t={t} i18nKey="projects.sessions" values={{ n: p.sessions }} components={{ num: <span className="num" /> }} />
                  </span>
                </>
              }
              onClick={() => (setSel(p.project), setDrawer(narrow))}
            />
          </div>
        ))}
      </List>
    );

  return (
    <div className={styles.body} data-wide={!open || undefined} data-flat="">
      <section className={styles.ccol} aria-label={t('common:nav.projects')}>
        <div className={styles.crow}>
          <span className={styles.search}>
            <SearchField value={q} label={t('projects.search')} placeholder={t('projects.search')} shortcut={keyText('⌘F')} maxLength={500} onChange={setQ} />
          </span>
        </div>
        <Panel>{list}</Panel>
      </section>
      {open && (
        <DetailCol narrow={narrow} open={drawer} label={t('projects.detailLabel')} onClose={() => setDrawer(false)}>
          <ProjectDetail key={open.project} project={open} onSession={onSession} {...(narrow ? { onClose: () => setDrawer(false) } : {})} />
        </DetailCol>
      )}
    </div>
  );
}

function ProjectDetail({ project, onSession, onClose }: { project: Project; onSession: (id: string, at: number) => void; onClose?: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const q = useQuery({ queryKey: ['memory', 'project', project.project], queryFn: () => get<MemorySessionsResponse>(`/memory/sessions?${new URLSearchParams({ project: project.project })}`) });
  return (
    <Frame id={project.project} head={<DetailHead title={nameOf(t, project)} micro="Project" {...(onClose ? { onClose } : {})} />}>
      <Block title={t('projects.progress')}>
        {project.days.length === 0 ? (
          <Note>{t('projects.noDays')}</Note>
        ) : (
          <Lines>
            {project.days.map((d) => (
              <Line key={d.date} at={d.date}>
                {d.summary}
              </Line>
            ))}
          </Lines>
        )}
      </Block>
      {project.next_steps.length > 0 && (
        <Block title={t('projects.nextStep')}>
          {project.next_steps.map((step) => (
            <Text key={step}>{step}</Text>
          ))}
        </Block>
      )}
      <Block
        title={t('projects.sessionsTitle')}
        note={<Trans t={t} i18nKey="projects.sessionCount" count={project.sessions} components={{ num: <span className="num" /> }} />}
      >
        {q.isError ? (
          <ErrBar message={t('projects.sessionsFailed', { reason: errorText(q.error) })} onRetry={() => void q.refetch()} />
        ) : !q.data ? (
          <Skel rows={3} />
        ) : q.data.sessions.length === 0 ? (
          <Note>{t('projects.noSessions')}</Note>
        ) : (
          <Lines>
            {q.data.sessions.map((s) => (
              <Line key={s.id} at={`${s.agent_name ?? t('common:nav.operator')} │ ${ymd(secToMs(s.start))} ${formatClock(secToMs(s.start))}`} end={<Lnk onClick={() => onSession(s.id, secToMs(s.start))}>{t('projects.viewInBrief')}</Lnk>}>
                {s.title}
              </Line>
            ))}
          </Lines>
        )}
      </Block>
    </Frame>
  );
}
