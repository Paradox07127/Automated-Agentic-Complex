import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { pluginKey } from '../../shell/plugins';
import { Btn, DevMark, Receipt, SRow } from '../../ui';
import { PowerState } from '../../ui/game';
import { useSettings } from './ctx';
import { DEV_ROWS, pluginOffText, useHelperLacks, useRowOff, useRowShown } from './registry';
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
  /** ⓘ beside the title. */
  info?: string;
  /** A state tag after the title, for a row whose control column its switch fills. */
  state?: ReactNode;
  control: ReactNode;
  /** Child row of the row or band above, drawn indented. */
  indent?: boolean;
  /** Label and control top-aligned, for a row whose description holds a list. */
  tall?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  children?: ReactNode;
}

/**
 * One settings row (the shared SRow): title, ⓘ and marks (deletes data, waits for a restart, not applied, developer), one description line, the
 * control column; a config.json row off its default gets the shared modified line and 已改动 with its ↺. Disabled while its plug-in is off, its description saying where to turn it on; absent outside
 * 开发者模式 for a developer row no link led to. A read-only group's cause stays in the bar above it. A row whose helper ops are missing stays, under a 未接入 strip that leads to 系统权限.
 * On the page (`foot`) the description goes to the page's foot line unless `keepDesc`; where to turn a plug-in on stays in the row as its subtitle.
 */
export function SetRow(p: SetRowProps) {
  const { goRow, foot } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const shown = useRowShown();
  const off = useRowOff()(p.id);
  const lacks = useHelperLacks();
  if (off) {
    const why = pluginOffText(off);
    // harness_bridge's rows sit under 「AI 对话」, the switch that turns it on.
    const desc = off === 'harness_bridge' ? <Btn variant="link" onClick={() => goRow(pluginKey('light_ai'))}>{why}</Btn> : why;
    return foot ? <Row {...p} subtitle={desc} desc={why} descTone={undefined} disabled disabledReason={why} /> : <Row {...p} desc={desc} descTone={undefined} disabled disabledReason={why} />;
  }
  if (!shown(p.id)) return null;
  if (!lacks(p.id)) return <Row {...p} />;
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
