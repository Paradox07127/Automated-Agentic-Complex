import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { pluginKey } from '../../shell/plugins';
import { Btn, DevMark, Receipt, SRow } from '../../ui';
import { PowerState } from '../../ui/game';
import { useSettings } from './ctx';
import { DEV_ROWS, helperLacks, pluginOffText, useRowOff, useRowShown } from './registry';
import styles from './rows.module.css';

interface SetRowProps {
  id: string;
  title: string;
  /** A short line kept under the title on the page, for a row whose title alone does not say what the choice does. */
  subtitle?: ReactNode;
  /** The one line under the title (on the page, in its foot line); the rest goes in `info`. */
  desc?: ReactNode;
  descTone?: 'attention' | 'bad' | 'ok';
  /** On the page, the description stays in the row too: for a warning no control of the row turns on or off. */
  keepDesc?: boolean;
  info?: string;
  state?: ReactNode;
  control: ReactNode;
  indent?: boolean;
  tall?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  children?: ReactNode;
}

/** One settings row. On the page (`foot`) the description goes to the page's foot line unless `keepDesc`; where to turn a plug-in on stays in the row. */
export function SetRow(p: SetRowProps) {
  const { goRow, foot } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const shown = useRowShown();
  const off = useRowOff()(p.id);
  if (off) {
    const why = pluginOffText(off);
    // harness_bridge's rows sit under 「AI 对话」, the switch that turns it on.
    const desc = off === 'harness_bridge' ? <Btn variant="link" onClick={() => goRow(pluginKey('light_ai'))}>{why}</Btn> : why;
    return <Row {...p} {...(foot ? { subtitle: desc, desc: why } : { desc })} descTone={undefined} disabled disabledReason={why} />;
  }
  if (!shown(p.id)) return null;
  if (!helperLacks(p.id)) return <Row {...p} />;
  return (
    <PowerState
      state="unlinked"
      mode="block"
      title={t('helper.title')}
      reason={t('helper.reason')}
      action={{ label: t('helper.action'), onClick: () => goRow('perms') }}
    >
      <Row {...p} />
    </PowerState>
  );
}

function Row({ id, title, subtitle, desc, descTone, keepDesc, info, state, control, indent, tall, disabled, disabledReason, children }: SetRowProps) {
  const { model, ro, sel, native, attention } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const off = disabled || ro;
  return (
    <SRow
      id={id}
      title={title}
      subtitle={subtitle}
      desc={desc}
      descTone={descTone}
      tip={info}
      marks={
        <>
          {state}
          {attention?.[id] && (
            <span className={styles.mark} data-k="attn" title={attention[id]}>
              {t('marks.attention')}
            </span>
          )}
          {native?.rows[id]?.destructive && (
            <span className={styles.mark} data-k="del">
              {t('marks.deletes')}
            </span>
          )}
          {model.pending[id] && (
            <span className={styles.mark} data-k="re">
              {t('marks.restart')}
            </span>
          )}
          {id in model.draft && (
            <span className={styles.mark} data-k="draft">
              {t('marks.draft')}
            </span>
          )}
          {DEV_ROWS.has(id) && <DevMark />}
          {/* With the marks, so the control keeps its width while it shows. */}
          {model.ok === id && (
            <div className={styles.saved}>
              <Receipt>{t('common:status.saved')}</Receipt>
            </div>
          )}
        </>
      }
      control={control}
      indent={indent}
      tall={tall}
      disabled={off}
      disabledReason={ro ? undefined : disabledReason}
      selected={sel === id}
      data-row={id}
      data-nav-target={`set-${id}`}
      data-keep-description={keepDesc || undefined}
    >
      {children}
    </SRow>
  );
}
