import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { InfoTip } from '../InfoTip';
import styles from './FeatureCard.module.css';

/** One fact under a feature card: ok ends in a green ✓ (granted, prerequisite on); need is orange (missing); onClick leads to the fix. */
export interface FeatureFact {
  label: string;
  tone?: 'ok' | 'need';
  /** Hover text: what the tag stands for or what pressing it does. */
  title?: string | undefined;
  onClick?: () => void;
}

/** 功能列表的卡片（.f-card） */
export interface FeatureCardProps {
  title: string;
  titleId: string;
  info: string;
  control: ReactNode;
  desc: string;
  facts: FeatureFact[];
  action?: ReactNode;
  on: boolean;
  [data: `data-${string}`]: string | undefined;
  id?: string;
}

export function FeatureCard({ title, titleId, info, control, desc, facts, action, on, ...rest }: FeatureCardProps) {
  const factsBox = useRef<HTMLSpanElement>(null);
  const shape = facts.map((f) => f.label).join('|');
  // A tag wrapped onto the cut-off second line is hidden, which also takes it out of the Tab order.
  useLayoutEffect(() => {
    const box = factsBox.current;
    if (!box) return;
    const fit = () => {
      const tags = [...box.children] as HTMLElement[];
      const top = tags[0]?.offsetTop ?? 0;
      for (const tag of tags) tag.style.visibility = tag.offsetTop > top ? 'hidden' : '';
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(box);
    return () => ro.disconnect();
  }, [shape]);
  return (
    <div className={styles.card} data-stub="FeatureCard" data-on={on || undefined} role="group" aria-labelledby={titleId} {...rest}>
      <div className={styles.head}>
        <h4 className={styles.name} id={titleId}>
          {title}
        </h4>
        <InfoTip>{info}</InfoTip>
        <span className={styles.ctl}>{control}</span>
      </div>
      <p className={styles.desc}>{desc}</p>
      <div className={styles.foot}>
        <span ref={factsBox} className={styles.facts}>
          {facts.map((f) =>
            f.onClick ? (
              <button key={f.label} type="button" className={styles.fact} data-tone={f.tone} title={f.title} onClick={f.onClick}>
                {f.label}
              </button>
            ) : (
              <span key={f.label} className={styles.fact} data-tone={f.tone} title={f.title}>
                {f.label}
              </span>
            ),
          )}
        </span>
        {action != null && <span className={styles.act}>{action}</span>}
      </div>
    </div>
  );
}
