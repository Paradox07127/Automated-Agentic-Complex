import type { PhraseRowProps } from './PhraseRow';

// The persona mock's catchphrases and its add row.
export const PhraseRowDemos: Array<{ name: string; props: PhraseRowProps }> = [
  { name: 'phrase', props: { text: '……嗯，我在。', when: '被点击时', onMore: () => undefined } },
  { name: 'add', props: { text: '添加口头禅', add: true, onAdd: () => undefined } },
];
