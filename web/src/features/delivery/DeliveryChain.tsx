import { useTranslation } from 'react-i18next';
import { formatClock, formatDuration, type Delivery } from '../../domain';
import i18next from '../../i18n';
import { NodeChain, type ChainNode, type ChainSegment } from '../../charts';
import styles from './DeliveryChain.module.css';

/** 交付轨：产出 → 送达 → 查看 → 决定，段长按真实时长；验证来源和产物自检分格接在同一行末尾。 */
export interface DeliveryChainProps {
  /** 交付 */
  delivery: Delivery;
  /** 当前时间，算「等待 N m」开放段 */
  now: number;
  /** compact 用在抽屉和总览刚完成，段时长放第二行，默认 main */
  size?: 'main' | 'compact' | 'desk';
}

// "查看" is the viewed receipt for the detail view, not for the artifacts.
const STEPS = ['produced', 'presented', 'viewed', 'decided'] as const;

function nodesOf(d: Delivery): ChainNode[] {
  const ts = [d.produced_at, d.presented_at, d.viewed_at, d.decided_at];
  const last = ts.reduce<number>((acc, t, i) => (t != null ? i : acc), -1);
  const verdict = d.state === 'accepted' ? i18next.t('features:delivery.accepted') : d.state === 'rejected' ? i18next.t('features:delivery.rejected') : '';
  const pending = i18next.t('common:status.pending');
  return STEPS.map((step, i) => {
    const label = i18next.t(`features:delivery.chain.steps.${step}`);
    const t = ts[i];
    const waiting = t == null && i === last + 1 && i >= 2;
    const state: ChainNode['state'] =
      t != null ? (i === 3 && d.state === 'accepted' ? 'ok' : 'done') : waiting ? 'current' : 'todo';
    const sub = t != null ? (i === 3 && verdict ? i18next.t('features:delivery.chain.decidedAt', { verdict, time: formatClock(t) }) : formatClock(t)) : waiting ? pending : '—';
    return { label, state, sub, waiting, tip: `${label} │ ${t != null ? formatClock(t) : waiting ? pending : i18next.t('features:delivery.chain.notReached')}\n${i18next.t(`features:delivery.chain.tips.${step}`)}` };
  });
}

function segmentsOf(d: Delivery, now: number): ChainSegment[] {
  const ts = [d.produced_at, d.presented_at, d.viewed_at, d.decided_at];
  return [1, 2, 3].map((i) => {
    const a = ts[i - 1];
    const b = ts[i];
    if (a != null && b != null) return { weight: Math.max(1, (b - a) / 60_000), label: formatDuration(b - a) };
    if (a != null && b == null) return { weight: Math.max(1, (now - a) / 60_000), label: i18next.t('features:delivery.chain.waiting', { duration: formatDuration(now - a) }), open: true };
    return { weight: 1 };
  });
}

export function DeliveryChain({ delivery, now, size = 'main' }: DeliveryChainProps) {
  const { t } = useTranslation(['features', 'common']);
  const arts = delivery.artifacts;
  const checked = arts.filter((a) => a.validation?.ok === true).length;
  const attempted = arts.filter((a) => a.self_checked).length;
  const hasResults = arts.some((a) => a.validation != null);
  const auto = delivery.verification_source === 'auto';
  return (
    <div data-stub="DeliveryChain" data-size={size} data-state={delivery.state} data-verify={delivery.verification_source} className={styles.root} aria-label={t('delivery.chain.label')}>
      <NodeChain nodes={nodesOf(delivery)} segments={segmentsOf(delivery, now)} size={size} label={t('delivery.chain.label')} category="mission" />
      {size !== 'desk' && (
        <div className={styles.foot}>
          <span
            className={styles.verify}
            data-tone={auto ? 'ok' : 'warning'}
            title={t(auto ? 'delivery.verify.autoTip' : delivery.outcome === 'failed' ? 'delivery.verify.failedTip' : 'delivery.verify.manualTip')}
          >
            {t(auto ? 'delivery.verify.auto' : delivery.outcome === 'failed' ? 'delivery.verify.failed' : 'shared.unverified')}
          </span>
          {arts.length > 0 && (
            <span className={styles.selfcheck}>
              {t('delivery.artifacts')}
              <span className={styles.cells} role="img" aria-label={t(hasResults ? 'delivery.selfcheck.passedLabel' : 'delivery.selfcheck.attemptedLabel', { n: hasResults ? checked : attempted, total: arts.length })}>
                {arts.map((a) => (
                  <i key={a.path} data-on={a.validation?.ok || undefined} title={`${a.name} │ ${t(a.validation ? (a.validation.ok ? 'delivery.selfcheck.passed' : 'delivery.selfcheck.failed') : a.self_checked ? 'delivery.selfcheck.attemptedNoResult' : 'delivery.selfcheck.notChecked')}`} />
                ))}
              </span>
              <span className="num">{hasResults ? checked : attempted}</span>
              <small className={styles.den}>/{arts.length}</small> {t(hasResults ? 'delivery.selfcheck.passed' : 'delivery.selfcheck.attempted')}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
