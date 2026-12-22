import { useContext, type ReactNode } from 'react';
import { SecHead } from '../../ui';
import { SettingsCtx } from './ctx';
import styles from './section.module.css';

interface SetSectionProps {
  title: string;
  /** ⓘ right after the title, only for what the rows do not already say. */
  info?: string;
  /** Right end of the head. */
  right?: ReactNode;
  children: ReactNode;
}

/** A section: the shared group title (SecHead, yellow on the settings page) with its ⓘ after the title and its right end after the rule, then the rows. */
export function SetSection({ title, info, right, children }: SetSectionProps) {
  const page = useContext(SettingsCtx)?.foot === true;
  return (
    <section className={[styles.sec, page && styles.page].filter(Boolean).join(' ')} aria-label={title}>
      <SecHead title={title} info={info || undefined} right={right} hue={page ? 'yellow' : undefined} />
      {children}
    </section>
  );
}
