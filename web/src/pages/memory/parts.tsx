import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MemorySource } from '../../domain';
import { Btn, IconBtn, Row as SharedRow, SecHead, Sheet, type RowProps as SharedRowProps } from '../../ui';
import { Barcode, Diamond, MicroLabel } from '../../ui/game';
import { useMaxWidth } from '../../shell/pageHooks';
import { SRC } from './model';
import styles from './parts.module.css';
import side from './Side.module.css';

const PATHS = {
  eye: 'M12 5c5 0 9 4.5 10.5 7C21 14.5 17 19 12 19S3 14.5 1.5 12C3 9.5 7 5 12 5zm0 3.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
  history: 'M13 3a9 9 0 1 1-8.6 11.6l2.8-.9A6 6 0 1 0 8 8.4L10 10H3V3l2.6 2.6A9 9 0 0 1 13 3zM12 7h2v5l3.5 2.1-1 1.7L12 13.2z',
  folder: 'M2 4h8l2 2.5h10V20H2z',
} as const;

export const Glyph = ({ name, size = 20 }: { name: keyof typeof PATHS; size?: number }) => (
  <svg className={styles.glyph} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
    <path fillRule="evenodd" d={PATHS[name]} />
  </svg>
);

export const useNarrow = (): boolean => useMaxWidth(1199);

/** Source mark: filled = 你说的, dot = 你确认的, half = 她看到的, dashed hatch = 她猜的; the word goes beside it. */
export const SrcMark = ({ src }: { src: MemorySource }) => <i className={styles.sg} data-s={SRC[src].key} aria-hidden="true" />;

export const Panel = ({ children }: { children: ReactNode }) => (
  <div className={styles.pn} data-theme="dark">
    {children}
  </div>
);

interface RowProps {
  lead: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  end?: ReactNode;
  selected: boolean;
  fresh?: boolean;
  /** The event tells a click from Enter or Space on the focused row. */
  onClick: NonNullable<SharedRowProps['onClick']>;
}

export function Row({ lead, title, sub, end, selected, fresh, onClick }: RowProps) {
  const { t } = useTranslation('memory');
  return (
    <SharedRow
      title={
        <>
          <span className={styles.lb}>{lead}</span>
          {title}
          {fresh && (
            <span className={styles.fresh} role="img" aria-label={t('tag.new')}>
              <Diamond />
            </span>
          )}
        </>
      }
      sub={sub != null ? <span className={styles.subs}>{sub}</span> : undefined}
      right={end}
      selected={selected}
      onClick={onClick}
    />
  );
}

export function DetailHead({ title, micro, onClose }: { title: ReactNode; micro: string; onClose?: () => void }) {
  const { t } = useTranslation('common');
  return (
    <div className={side.dh}>
      <i className={side.y} aria-hidden="true" />
      <span className={side.dt}>{title}</span>
      <MicroLabel>{micro}</MicroLabel>
      <span className={side.bcode}>
        <Barcode width={86} height={18} />
      </span>
      {onClose && <IconBtn icon="close" label={t('actions.close')} size="sm" onClick={onClose} />}
    </div>
  );
}

export const Block = ({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) => (
  <section className={side.blk} aria-label={title}>
    <SecHead title={title} right={note} />
    {children}
  </section>
);

export const Quote = ({ children, meta }: { children: ReactNode; meta?: ReactNode }) => (
  <div className={side.ev}>
    <div className={side.evt}>{children}</div>
    {meta != null && <div className={side.m}>{meta}</div>}
  </div>
);

export const Lnk = ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
  <Btn variant="text" size="sm" onClick={onClick}>
    {children}
  </Btn>
);

export function DetailCol({ narrow, open, label, onClose, children }: { narrow: boolean; open: boolean; label: string; onClose: () => void; children: ReactNode }) {
  if (!narrow)
    return (
      <aside className={side.dcol} aria-label={label}>
        {children}
      </aside>
    );
  return (
    <Sheet open={open} title={label} width={420} head="none" onClose={onClose}>
      {children}
    </Sheet>
  );
}

export const List = ({ children, label }: { children: ReactNode; label?: string }) => (
  <div className={styles.list} role={label ? 'group' : undefined} aria-label={label}>
    {children}
  </div>
);
