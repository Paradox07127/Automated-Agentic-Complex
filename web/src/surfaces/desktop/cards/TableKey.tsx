import { useId, type ReactNode } from 'react';
import { hud } from './gameUi';
import styles from '../CardsRoot.module.css';

/** `choice`: the pressed key while the table answers, `notSelect` the others then; `empty`: cannot be pressed now; `out`: playing its way out. */
type KeyState = 'normal' | 'choice' | 'notSelect' | 'empty' | 'out';

/** One of the table's keys, built as the game's bar: 停牌 the blue one at the table's lower left, `go` the yellow one at its lower
 *  right, leave the white plate over its top left. A key that cannot be pressed says why. */
export function TableKey({ tone, draw, state, reason, onPress, children, tip }: {
  tone: 'stand' | 'go' | 'leave';
  /** 抽牌: the drawing loop. */
  draw?: boolean;
  state: KeyState;
  reason: string;
  onPress: () => void;
  children: string;
  tip?: ReactNode;
}) {
  const reasonId = useId();
  const out = state === 'out';
  const disabled = state === 'empty' || state === 'notSelect';
  const icon = tone === 'leave' ? 'deco_mainhud_exit_icon' : tone === 'stand' ? 'deco_card_game_hud_14' : null;
  return (
    <span className={styles.key} data-tone={tone} data-state={state} aria-hidden={out || undefined} inert={out || undefined}>
      {!out && tip}
      <button
        type="button"
        data-region={out ? undefined : ''}
        aria-disabled={disabled || undefined}
        aria-busy={state === 'choice' || undefined}
        aria-describedby={disabled ? reasonId : undefined}
        title={disabled ? reason : undefined}
        onClick={() => {
          if (state === 'normal') onPress();
        }}
      >
        {tone !== 'leave' && (
          <>
            <span className={styles.keyCap} data-layer="cap" aria-hidden="true" />
            <span className={styles.keyBar} data-layer="bar" aria-hidden="true" />
            {tone === 'go' && <span className={styles.keyStripe} data-layer="stripe" aria-hidden="true" />}
            <span className={styles.keyLight} data-layer="light" aria-hidden="true" />
            <span className={styles.keySelect} data-layer="select" aria-hidden="true">
              <img src={hud('deco_card_game_hud_06')} alt="" draggable={false} />
            </span>
          </>
        )}
        {draw && <DrawLoop />}
        {icon && (
          <span className={styles.keyIcon} aria-hidden="true">
            <img src={hud(icon)} alt="" draggable={false} />
          </span>
        )}
        <span className={styles.keyLabel}>{children}</span>
      </button>
      {disabled && (
        <span id={reasonId} hidden>
          {reason}
        </span>
      )}
    </span>
  );
}

/** 抽牌's icon, the game's loop: the figure, the card on its yellow square and the three edges of the cards under it. */
function DrawLoop() {
  return (
    <span className={styles.drawLoop} data-layer="loop" aria-hidden="true">
      <img className={styles.drawFigure} src={hud('deco_card_game_hud_02_1')} alt="" draggable={false} />
      <span className={styles.drawEdges}>
        <i />
        <i />
        <i />
      </span>
      <span className={styles.drawCard}>
        <img src={hud('deco_card_game_hud_02_2')} alt="" draggable={false} />
      </span>
    </span>
  );
}
