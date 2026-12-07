// 从记忆页 EpisodeEvidence 复制：GET /episodes/{id}/evidence 的依据行和运行回执，只在抽屉打开时读。
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get, seg } from '../../bridge/agentd';
import i18next from '../../i18n';
import { formatMs } from '../../domain';
import { RawFold } from '../../features/trace';
import { ErrBar, KV, Pill, Sheet, Skel } from '../../ui';
import { BACKEND } from '../pipeline/labels';
import { errorText } from './data';
import s from './Panels.module.css';

/** GET /episodes/{id}/evidence (server.py `_episode_evidence`). */
interface WireEvidence {
  header: string[];
  lines: Array<{ n: number; tag: string; text: string }>;
  run: {
    backend: string;
    model: string;
    attempt: number;
    duration_ms: number;
    outcome: string;
    reasons: unknown[];
  } | null;
}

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

/** What one source item says: a work record's card text, a role task's result in a sentence. */
function contentText(item: Record<string, unknown>): string | null {
  const c = item.content;
  if (c == null || c === '') return null;
  if (typeof c === 'string') return i18next.t('observe:evidence.content', { text: c });
  if (!isObj(c)) return null;
  if (item.kind === 'role_task') {
    const result = item.verified === true ? 'observe:evidence.taskDone' : c.error != null || c.reason != null ? 'observe:evidence.taskNotDone' : 'observe:evidence.taskReview';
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
  const q = useQuery({
    queryKey: ['observe', 'evidence', id],
    queryFn: () => get<WireEvidence>(`/episodes/${seg(id ?? '')}/evidence`),
    enabled: id != null,
    // The lines quote what was on screen; nothing is kept after the sheet closes.
    gcTime: 0,
  });
  const d = q.data;
  const run = d?.run;
  const lines = (d?.lines ?? []).map((l) => ({ ...l, shown: lineOf(l.text) }));
  const raw = [...(d?.header ?? []), ...lines.filter((l) => l.shown.raw).map((l) => `${l.n} ${l.text}`)];
  return (
    <Sheet open={id != null} title={t('evidence.title')} width={480} onClose={onClose}>
      {q.isError ? (
        <ErrBar message={errorText(q.error)} onRetry={() => void q.refetch()} />
      ) : !d ? (
        <Skel rows={5} />
      ) : (
        <RawFold summary={[t('evidence.summary', { count: d.lines.length })]} {...(raw.length > 0 ? { raw: raw.join('\n'), rawLabel: t('evidence.rawLabel') } : {})}>
          <div className={s.evBody}>
            <KV
              items={
                run
                  ? [
                      {
                        key: t('evidence.resultKey'),
                        value: Object.hasOwn(OUTCOME, run.outcome) ? t(OUTCOME[run.outcome as keyof typeof OUTCOME]) : t('evidence.outcomeOther'),
                      },
                      {
                        key: t('evidence.engine'),
                        value: <span title={run.backend}>{BACKEND[run.backend] ?? t('evidence.engineOther')}</span>,
                      },
                      { key: t('evidence.model'), value: run.model, mono: true },
                      {
                        key: t('evidence.duration'),
                        value: <span className="num">{formatMs(run.duration_ms)}</span>,
                      },
                      ...(run.attempt > 1
                        ? [
                            {
                              key: t('evidence.attempt'),
                              value: <span className="num">{t('evidence.attemptN', { n: run.attempt })}</span>,
                            },
                          ]
                        : []),
                    ]
                  : [{ key: t('evidence.resultKey'), value: t('evidence.noRun') }]
              }
            />
            <ol className={s.evLines}>
              {lines.map((l) => (
                <li key={l.n} className={s.evLine}>
                  <span className={`${s.cap} num`}>{l.n}</span>
                  <Pill tone="neutral">{Object.hasOwn(TAG, l.tag) ? t(TAG[l.tag as keyof typeof TAG]) : t('evidence.tagOther')}</Pill>
                  <span className={s.evText} data-selectable="">
                    {l.shown.text}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        </RawFold>
      )}
    </Sheet>
  );
}
