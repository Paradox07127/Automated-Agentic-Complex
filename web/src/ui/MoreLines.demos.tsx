import type { MoreLinesProps } from './MoreLines';

export const MoreLinesDemos: Array<{ name: string; props: MoreLinesProps }> = [
  { name: 'closed', props: { total: 45, open: false, onToggle: () => {} } },
  { name: 'open', props: { total: 45, open: true, onToggle: () => {} } },
];
