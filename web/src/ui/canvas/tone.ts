import type { CSSProperties } from 'react';
import type { CanvasPoint, CanvasTone } from './geometry';

const TONE: Record<CanvasTone, string> = {
  accent: 'var(--ef-accent)',
  blue: 'var(--ef-mission-accent)',
  green: 'var(--ef-g-mission-green)',
  orange: 'var(--ef-g-reddot)',
  violet: 'var(--ef-g-violet)',
  white: 'var(--ef-text-1)',
};

/** `--tone` for a colour strip, port or legend mark. */
export const toneStyle = (tone: CanvasTone | undefined): CSSProperties | undefined => (tone ? ({ '--tone': TONE[tone] } as CSSProperties) : undefined);

/** Position by transform, so a drag frame moves the element without a layout. */
export const at = (p: CanvasPoint) => `translate(${p.x}px, ${p.y}px)`;
