import { useContext, type ReactNode } from 'react';
import { SecHead } from '../../ui';
import { FeatureCards } from './featureState';
import card from './card.module.css';
import styles from './section.module.css';

export interface SetSectionProps {
  title: string;
  /** ⓘ right after the title, only for what the rows do not already say. */
  info?: string;
  /** Right end of the head. */
  right?: ReactNode;
  children: ReactNode;
}

/** A section: the shared group title (SecHead) with its ⓘ after the title and its right end after the rule, then the rows; on 功能 its cards in a grid. */
export function SetSection({ title, info, right, children }: SetSectionProps) {
  const cards = useContext(FeatureCards);
  return (
    <section className={cards ? `${styles.sec} ${card.sec}` : styles.sec} aria-label={title}>
      <SecHead title={title} info={info || undefined} right={right} />
      {cards ? <div className={card.grid}>{children}</div> : children}
    </section>
  );
}
