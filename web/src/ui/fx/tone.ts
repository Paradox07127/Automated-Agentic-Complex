/** Game colours of the effect kit, each a `--ef-*` token. */
export type FxTone = 'yellow' | 'ring-yellow' | 'techline' | 'white' | 'ring';

const TOKEN: Record<FxTone, string> = {
  yellow: 'g-yellow',
  'ring-yellow': 'g-ring-yellow',
  techline: 'g-techline',
  white: 'g-btn-hover',
  ring: 'g-ring-3',
};

export function toneVar(tone: FxTone): string {
  return `var(--ef-${TOKEN[tone]})`;
}
