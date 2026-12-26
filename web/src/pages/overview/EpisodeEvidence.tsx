import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get, seg } from '../../bridge/agentd';
import type { EpisodeEvidenceResponse } from '../../bridge/agentd-routes.generated';
import i18next from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import { formatMs } from '../../domain';
import { useDevMode } from '../../shell/devMode';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { RawFold } from '../../features/trace';
import { KV, Pill, Region, Sheet } from '../../ui';
import { KERNEL_LABEL } from '../settings/fields';
import { OffNote } from './Parts';
import s from './Timeline.module.css';

const OUTCOME = {
  committed: 'observe:evidence.outcome.committed',
  completed: 'observe:evidence.outcome.completed',
  no_new_knowledge: 'observe:evidence.outcome.no_new_knowledge',
  failed: 'observe:evidence.outcome.failed',
  rejected: 'observe:evidence.outcome.rejected',
  cancelled: 'common:status.canceled',
} as const;
/** The tags agentd writes on an evidence line, some of them in Chinese. */
const TAG = {
  你: 'observe:evidence.tag.user',
  agent: 'common:nav.operator',
  自动: 'observe:evidence.tag.auto',
  猜测: 'observe:evidence.tag.guess',
  conversation: 'common:nav.chat',
  external_work_record: 'observe:evidence.tag.workRecord',
  role_task: 'observe:evidence.tag.roleTask',
} as const;

const isObj = (v: unknown): v is Record<string, unknown> => v != null && typeof v === 'object' && !Array.isArray(v);
const textOf = (v: unknown) => (typeof v === 'string' ? v : '');

function contentText(item: Record<string, unknown>): string | null {
  const c = item.content;
  if (c == null || c === '') return null;
  if (typeof c === 'string') return i18next.t('observe:evidence.content', { text: c });
  if (!isObj(c)) return null;
  if (item.kind === 'role_task') {
    const result = item.verified === true || (c.ok !== false && c.error == null && c.reason == null) ? 'observe:evidence.taskDone' : 'observe:evidence.taskNotDone';
    return i18next.t('observe:evidence.result', { text: i18next.t(result) });
  }
  return textOf(c.text) || null;
}

/** A character-kernel line is the JSON of its source item; show what was said and found, and fold the JSON of an object content. */
function lineOf(text: string): { text: string; raw: boolean } {
  if (!text.startsWith('{')) return { text, raw: false };
  try {
    const item = JSON.parse(text) as Record<string, unknown>;
    const parts = [
      textOf(item.user) && i18next.t('observe:evidence.user', { text: textOf(item.user) }),
      textOf(item.assistant) && i18next.t('observe:evidence.reply', { text: textOf(item.assistant) }),
      contentText(item),
    ].filter(Boolean);
    return parts.length > 0 ? { text: parts.join(' │ '), raw: isObj(item.content) } : { text: i18next.t('observe:evidence.nothing'), raw: true };
  } catch {
    return { text, raw: false };
  }
}

export function EpisodeEvidence({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { t } = useTranslation(['observe', 'common']);
  const dev = useDevMode();
  const on = usePlugins().daily_brief;
  const source = on ? id : null;
  const q = useQuery({
    queryKey: ['observe', 'evidence', source],
    queryFn: async ({ signal }) => {
      const data = await get<EpisodeEvidenceResponse>(`/episodes/${seg(source!)}/evidence`);
      signal.throwIfAborted();
      return data;
    },
    enabled: source != null,
    // A closed sheet or a disabled plug-in must release the quoted text, including a late reply.
    gcTime: 0,
  });
  return (
    <Sheet open={id != null} title={t('evidence.title')} width={480} onClose={onClose}>
      {!on && <OffNote plugin="daily_brief" what={offReason('daily_brief')} go={navigate} />}
      {on && <Region q={q} what={t('evidence.title')} reserve={{ rows: 5 }}>
        {(d) => {
          const lines = d.lines.map((l) => ({ ...l, shown: lineOf(l.text) }));
          const raw = [t('evidence.header'), ...lines.filter((l) => l.shown.raw).map((l) => `${l.n} ${l.text}`)];
          return (
            <RawFold summary={[t('evidence.summary', { count: d.lines.length })]} {...(dev && { raw: raw.join('\n') })} rawLabel={t('evidence.rawLabel')}>
              <div className={s.evBody}>
                <KV
                  items={[
                    {
                      key: t('evidence.resultKey'),
                      value: Object.hasOwn(OUTCOME, d.run.outcome) ? t(OUTCOME[d.run.outcome as keyof typeof OUTCOME]) : t('evidence.outcomeOther'),
                    },
                    ...(dev
                      ? [
                          { key: t('evidence.engine'), value: <span title={d.run.backend}>{KERNEL_LABEL[d.run.backend] ?? t('evidence.engineOther')}</span> },
                          { key: t('evidence.model'), value: d.run.model, mono: true },
                          { key: t('evidence.duration'), value: <span className="num">{formatMs(d.run.duration_ms)}</span> },
                        ]
                      : []),
                  ]}
                />
                <ol className={s.evLines}>
                  {lines.map((l) => (
                    <li key={l.n} className={s.evLine}>
                      <span className={`${s.cap} num`}>{l.n}</span>
                      <Pill tone="neutral">{Object.hasOwn(TAG, l.tag) ? t(TAG[l.tag as keyof typeof TAG]) : t('evidence.tagOther')}</Pill>
                      <span className={s.evText} data-selectable="">
                        {unmasked(l.shown.text)}
                      </span>
                    </li>
                  ))}
                </ol>
              </div>
            </RawFold>
          );
        }}
      </Region>}
    </Sheet>
  );
}
