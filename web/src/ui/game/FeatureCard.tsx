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

/**
 * 功能列表的卡片（.f-card）：设置行的灰板和等高线，左缘色条开着黄、关着灰；名字、ⓘ 和右上的开关一行，下面一句说明，
 * 再下面一行事实小签（✓ 已满足、橙色缺的那项，点了去补），右下一枚操作键。关着的卡名字和说明压暗。
 */
export interface FeatureCardProps {
  /** 功能名 */
  title: string;
  /** 名字元素的 id（卡片的 aria-labelledby 指向它） */
  titleId: string;
  /** ⓘ 里的说明 */
  info: string;
  /** 右上的开关 */
  control: ReactNode;
  /** 一句说明 */
  desc: string;
  /** 事实小签，只占一行：放不下的整枚不显示，要紧的排前面 */
  facts: FeatureFact[];
  /** 右下的操作键（Btn size="sm"） */
  action?: ReactNode;
  /** 开着 */
  on: boolean;
  /** data-* 属性写到根元素上（跳转定位用） */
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
