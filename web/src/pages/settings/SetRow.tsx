import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { pluginKey } from '../../shell/plugins';
import { Btn, DevMark, Receipt, SRow } from '../../ui';
import { useSettings } from './ctx';
import { DEV_ROWS, pluginOffText, useRowOff, useRowShown } from './registry';
import styles from './rows.module.css';

const VOICE_INPUT_ROWS: ReadonlySet<string> = new Set(['hk_ptt', 'hk_talk', 'micDevice']);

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
  const { t } = useTranslation('settings');
  const shown = useRowShown();
  const off = useRowOff()(p.id);
  if (off) {
    const why = pluginOffText(off);
    // harness_bridge's rows sit under 「AI 对话」, the switch that turns it on.
    const desc = off === 'harness_bridge' ? <Btn variant="link" onClick={() => goRow(pluginKey('light_ai'))}>{why}</Btn> : why;
    return <Row {...p} {...(foot ? { subtitle: desc, desc: why } : { desc })} descTone={undefined} disabled disabledReason={why} />;
  }
  if (!shown(p.id)) return null;
  if (VOICE_INPUT_ROWS.has(p.id) && !getBridge().capabilities.voiceInput) {
    const why = t('controls.voiceNeedsMacos');
    return <Row {...p} {...(foot ? { subtitle: why, desc: undefined } : { desc: why })} descTone={undefined} disabled disabledReason={why} />;
  }
  return <Row {...p} />;
}

/** 已保存 beside a row's title for a moment after its save; with the marks, so the control keeps its width. */
export function SavedMark({ id }: { id: string }) {
  const { model } = useSettings();
  const { t } = useTranslation('common');
  return model.ok === id && (
    <div className={styles.saved}>
      <Receipt>{t('status.saved')}</Receipt>
    </div>
  );
}

function Row({ id, title, subtitle, desc, descTone, keepDesc, info, state, control, indent, tall, disabled, disabledReason, children }: SetRowProps) {
  const { ro, sel, native, attention } = useSettings();
  const { t } = useTranslation('settings');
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
          {DEV_ROWS.has(id) && <DevMark />}
          <SavedMark id={id} />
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
