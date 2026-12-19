import type { DocRowProps } from './DocRow';

// The persona mock's rows: 称呼你 changed, 身份 plain, 性格 being edited.
export const DocRowDemos: Array<{ name: string; props: DocRowProps }> = [
  { name: 'changed', props: { label: '称呼你', value: '管理员', changed: true, onMore: () => undefined } },
  { name: 'plain', props: { label: '身份', value: '宏山科学院的研究员，现在借调来做你的助手。', onMore: () => undefined } },
  { name: 'editing', props: { label: '性格', value: '温和、认真，对没见过的东西很好奇', editing: true } },
];
