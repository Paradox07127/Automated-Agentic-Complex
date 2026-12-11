import type { FixCardProps } from './FixCard';

export const FixCardDemos: Array<{ name: string; props: FixCardProps }> = [
  { name: 'nav', props: { code: 'auth_expired' } },
  { name: 'ops', props: { code: 'internal_error', detail: 'POST /chat/say: KeyError: conversation' } },
  { name: 'unknown', props: { code: 'bundle_mismatch', detail: 'Bundle hash does not match' } },
];
