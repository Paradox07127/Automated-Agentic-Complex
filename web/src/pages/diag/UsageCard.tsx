import { useTranslation } from 'react-i18next';
import { formatTokens, type WireDiagBudget, type WireUsage } from '../../domain';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';
import { SecHead, Spinner } from '../../ui';
import { GameFrame, MicroLabel } from '../../ui/game';
import styles from './Flow.module.css';

const TOKC = ['in', 'cache', 'out'] as const;
const tokName = (id: (typeof TOKC)[number]): string => i18next.t(`diag:usage.tokens.${id}`);
/** usage.py billing channels. */
const CHANNEL: Readonly<Record<string, string>> = {
  anthropic_api: 'Anthropic',
  openai_api: 'OpenAI',
  chatgpt_subscription: 'Codex CLI',
  deepseek_api: 'DeepSeek',
};
const channelName = (k: string): string =>
  CHANNEL[k] ?? (k === 'compatible_api' ? i18next.t('diag:usage.channel.compatible') : k === 'unknown' ? i18next.t('diag:usage.channel.unknown') : k);
/** usage.record call names: character_agent, desktop_task, live_voice and semantic.py PURPOSES; mouth, observe_summary, decision and judge
 *  only the demo data still uses. */
const CALL_LABEL: Readonly<Record<string, string>> = labelTable(
  [
    'mouth', 'character_agent', 'observe_summary', 'decision', 'judge', 'desktop_task', 'live_voice', 'memory_extract', 'observation_interpret',
    'observation_vision', 'observation_brief', 'observation_summary', 'user_vision', 'proactive_decide', 'facing_decide', 'review', 'thought',
    'look', 'repeat', 'worklog_fast', 'worklog_deep', 'model_test',
  ] as const,
  (id) => i18next.t(`diag:usage.call.${id}`),
);

const parts = (u: WireUsage) => ({ in: u.input_tokens, cache: u.cache_read_input_tokens + u.cache_creation_input_tokens, out: u.output_tokens });

type BarRow = { k: string; label: string; v: number };

/** Grey bars, the largest one in the emphasis colour. */
function DgBars({ rows, label }: { rows: BarRow[]; label: string }) {
  const mx = Math.max(1, ...rows.map((r) => r.v));
  const top = rows.reduce<(typeof rows)[number] | null>((a, b) => (!a || b.v > a.v ? b : a), null);
  return (
    <div className={styles.bars} role="list" aria-label={label}>
      {rows.map((r) => (
        <div key={r.k} role="listitem" className={styles.bar} data-em={r === top || undefined}>
          <span className={styles.bl}>{r.label}</span>
          <span className={styles.bt}>
            <i style={{ width: `${(r.v / mx) * 100}%` }} />
          </span>
          <span className={styles.bv}>{i18next.t('diag:flow.count', { count: r.v })}</span>
        </div>
      ))}
    </div>
  );
}

export interface UsageCardProps {
  budget: WireDiagBudget | null;
  /** /diag/state is still on its first read. */
  loading: boolean;
  /** Why /diag/state could not be read, while nothing has been; null otherwise. */
  unread: string | null;
}

/** 模型调用 (`/diag/state` budget.model): today's calls by kind and tokens by channel. */
export function UsageCard({ budget, loading, unread }: UsageCardProps) {
  const { t } = useTranslation('diag');
  const m = budget?.model ?? null;
  const chans = m
    ? Object.entries(m.by_channel)
        .filter(([, u]) => u.calls > 0)
        .map(([k, u]) => ({ k, label: channelName(k), p: parts(u) }))
    : [];
  const cmax = Math.max(1, ...chans.map((c) => c.p.in + c.p.cache + c.p.out));
  const calls = m
    ? Object.entries(m.by_call)
        .map(([k, u]) => ({ k, label: CALL_LABEL[k] ?? k, v: u.calls }))
        .sort((a, b) => b.v - a.v)
    : [];
  return (
    <section id="diag-usage" className={styles.col} data-nav-target="diag-usage" aria-label={t('usage.title')}>
      <SecHead
        variant="diag"
        title={t('usage.title')}
        info={t('usage.info')}
        right={t('shared.today')}
      />
      <GameFrame label={t('usage.frame')}>
        <div className={styles.calls}>
          <MicroLabel>BY CALL</MicroLabel>
          {calls.length > 0 ? <DgBars label={t('usage.byCall')} rows={calls} /> : <p className={styles.note}>{loading ? <><Spinner /> {t('usage.reading')}</> : unread != null ? i18next.t('ui:readFailed', { reason: unread }) : t('usage.noCalls')}</p>}
          <MicroLabel>BY CHANNEL TOKEN</MicroLabel>
          {chans.length > 0 ? (
            <div className={styles.bars} role="list" aria-label={t('usage.byChannel')}>
              {chans.map((c) => {
                const sum = c.p.in + c.p.cache + c.p.out;
                return (
                  <div key={c.k} role="listitem" className={styles.bar} aria-label={`${c.label} ${TOKC.map((id) => `${tokName(id)} ${formatTokens(c.p[id])}`).join(' │ ')}`}>
                    <span className={styles.bl}>{c.label}</span>
                    <span className={styles.stk} style={{ width: `${(sum / cmax) * 100}%` }}>
                      {TOKC.map((id) => (
                        <i key={id} data-k={id} style={{ width: `${sum ? (c.p[id] / sum) * 100 : 0}%` }} />
                      ))}
                    </span>
                    <span className={styles.bv}>{formatTokens(sum)}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className={styles.note}>{m ? TOKC.map((id) => `${tokName(id)} ${formatTokens(parts(m)[id])}`).join(' │ ') : '—'}</p>
          )}
        </div>
      </GameFrame>
    </section>
  );
}
