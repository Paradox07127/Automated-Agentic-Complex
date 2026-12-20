import type { CSSProperties } from 'react';
import type { DesktopState } from '../../../bridge';

/** 气泡透明度 without a setting. */
const BUBBLE_ALPHA = 0.9;

/** The bubble's opacity setting as the `--bubble-a` style. */
export const bubbleAlpha = (state: Pick<DesktopState, 'bubbleOpacity'> | null) =>
  ({ '--bubble-a': String(state?.bubbleOpacity ?? BUBBLE_ALPHA) }) as CSSProperties;
