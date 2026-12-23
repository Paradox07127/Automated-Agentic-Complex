import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn } from '../Btn';
import styles from './PowerState.module.css';

/** 通电状态（游戏 BuildingStateStopped / NoPower / NotLinked） */
export interface PowerStateProps {
  /** null, of a block: powered, only the content shows, and it stays mounted when the state changes. */
  state: 'off' | 'unlinked' | null;
  mode: 'page' | 'block';
  title: string;
  reason: ReactNode;
  action?: { label: string; onClick: () => void } | undefined;
  more?: ReactNode;
  children: ReactNode;
  /** 在桌面浮层上：HUD 底色，字不小于 13 px，按钮用中号；内容只去色、不降透明度，浮层上的字照样读得清 */
  hud?: boolean;
  guide?: string;
}

type Unpowered = NonNullable<PowerStateProps['state']>;

const WORD = { off: 'status.off', unlinked: 'status.notConnected' } as const;
const MICRO = { off: 'STATE CLOSED', unlinked: 'POWER NOT LINKED' } as const;

/** icon_ui_power_pole_machine_state_4 */
export function OffGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-shape="off">
      <circle cx="12" cy="12" r="9.6" fill="none" stroke="currentColor" strokeWidth="2.6" pathLength="100" strokeDasharray="38 12" transform="rotate(-80 12 12)" />
      <path d="M6.8 6.8l3.8 3.8M17.2 6.8l-3.8 3.8M6.8 17.2l3.8-3.8M17.2 17.2l-3.8-3.8" stroke="currentColor" strokeWidth="2.8" />
    </svg>
  );
}

/** icon_ui_power_pole_machine_state_1 */
function PlugGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false" data-shape="plug">
      <path d="M0 14.6h6v2.8H0zM13 9v14h-1.5a7 7 0 0 1 0-14z" fill="currentColor" />
      <path className={styles.link} d="M16 11.5h3.5v2.6H16zM16 17.9h3.5v2.6H16z" fill="currentColor" />
      <path d="M19.5 9H21a7 7 0 0 1 0 14h-1.5zM26 14.6h6v2.8h-6z" fill="currentColor" />
    </svg>
  );
}

const glyph = (state: Unpowered, size: number) => (state === 'off' ? <OffGlyph size={size} /> : <PlugGlyph size={size} />);

/** 色块状态词 + α0.6 的箭头尾，深色字 */
function Word({ state }: { state: Unpowered }) {
  const { t } = useTranslation('common');
  return (
    <span className={styles.word}>
      <b>{t(WORD[state])}</b>
      <i className={styles.tail} aria-hidden="true" />
    </span>
  );
}

export function PowerState({ state, mode, title, reason, action, more, children, hud, guide }: PowerStateProps) {
  const id = useId();
  const go = action && (
    <Btn variant="ghost" size={mode === 'page' || hud ? 'md' : 'sm'} go onClick={action.onClick}>
      {action.label}
    </Btn>
  );
  if (mode === 'block')
    return (
      <div className={state ? styles.block : styles.powered} data-stub={state ? 'PowerState' : undefined} data-state={state ?? undefined} data-mode="block" data-hud={hud || undefined}>
        {state && <div className={styles.strip} role="status" aria-labelledby={id} data-guide={guide}>
          <span className={styles.mark}>{glyph(state, 20)}</span>
          <Word state={state} />
          <span className={styles.text}>
            <b id={id}>{title}</b>
            <span className={styles.why}>{reason}</span>
          </span>
          <span className={styles.acts}>
            {more}
            {go}
          </span>
        </div>}
        <div className={state ? styles.content : styles.powered} data-dim={state ? '' : undefined}>
          {children}
        </div>
      </div>
    );
  if (!state) return children;
  return (
    <div className={styles.page} data-stub="PowerState" data-state={state} data-mode="page" data-hud={hud || undefined}>
      <div className={styles.content} data-dim="" inert>
        {children}
      </div>
      <div className={styles.veil} data-bare={children == null || undefined}>
        <div className={styles.board} role="status" aria-labelledby={id}>
          <span className={styles.plate}>
            <i className={styles.halo} aria-hidden="true" />
            <i className={styles.halo} aria-hidden="true" />
            {glyph(state, 48)}
          </span>
          <div className={styles.body}>
            <span className={styles.head}>
              <Word state={state} />
              <span className={styles.micro} aria-hidden="true">
                {MICRO[state]}
              </span>
            </span>
            <h2 id={id} className={styles.title}>
              {title}
            </h2>
            <p className={styles.reason}>{reason}</p>
            <span className={styles.acts}>
              {more}
              {go}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 放不下状态条的地方（状态格、小标签） */
export interface PowerMarkProps {
  state: Unpowered;
  reason?: string;
}

export function PowerMark({ state, reason }: PowerMarkProps) {
  const { t } = useTranslation('common');
  return (
    <span className={styles.tag} data-stub="PowerMark" data-state={state} title={reason}>
      {glyph(state, 16)}
      {t(WORD[state])}
    </span>
  );
}
