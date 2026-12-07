import { useTranslation } from 'react-i18next';
import '../i18n';
import { stateVisual, type RunPhase, type RunState } from '../domain';
import { ShapeGlyph } from './StateMark';
import common from './chart.module.css';
import styles from './RunRing.module.css';

const PHASE_TEXT = { prepare: 'charts:runRing.phase.prepare', tool: 'common:status.working', verify: 'charts:runRing.phase.verify', awaiting: 'common:status.pending' } as const satisfies Record<RunPhase, string>;

/** 运行状态框：思考/执行工具画墨色实线框，等你黄块 ◆，出错黄块 ✕，结束空心；框心写阶段字；最小 22 px。 */
export interface RunRingProps {
  /** 运行状态 */
  state: RunState;
  /** 阶段，决定环心字形：准 / 工 / 验 / 等 */
  phase?: RunPhase;
  /** 类别，只写进 data-category；颜色只表示状态 */
  category?: 'mission' | 'neutral';
  /** 22 / 20 px，默认 md */
  size?: 'md' | 'desk';
}

export function RunRing({ state, phase, category = 'mission', size = 'md' }: RunRingProps) {
  const { t } = useTranslation(['charts', 'common']);
  const v = stateVisual(state);
  const glyph = phase && (v.tone === 'running' || v.tone === 'waiting') ? t(`runRing.glyph.${phase}`) : '';
  const label = phase && v.tone === 'running' ? `${v.label} │ ${t(PHASE_TEXT[phase])}` : v.label;
  const big = v.shape === 'ring' || v.shape === 'diamond';
  return (
    <span role="img" data-stub="RunRing" data-tone={v.tone} data-shape={v.shape} data-category={category} data-size={size} className={`${styles.root} ${common.tip}`} aria-label={label} data-tip={label}>
      {v.shape === 'ring' && <span className={styles.ring} aria-hidden="true" />}
      {v.shape === 'diamond' && <span className={styles.diamond} aria-hidden="true" />}
      {!big && (
        <span className={styles.small} aria-hidden="true">
          <ShapeGlyph shape={v.shape} token={v.token} size={12} />
        </span>
      )}
      {glyph && (
        <b className={styles.glyph} aria-hidden="true">
          {glyph}
        </b>
      )}
    </span>
  );
}
