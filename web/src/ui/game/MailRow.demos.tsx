import type { MailRowProps } from './MailRow';

const base = { kind: '约定', title: '周报按项目分组，不按日期', sub: '从今天 14:22 的对话里推断', newLabel: '新的', onPress: () => undefined };

export const MailRowDemos: Array<{ name: string; props: MailRowProps }> = [
  { name: 'picked', props: { ...base, isNew: true, selected: true } },
  { name: 'rest', props: { ...base, kind: '线索', title: '构建习惯用 swift build -c release', sub: '从今天 11:00–11:45 的观察里看到', selected: false } },
  { name: 'busy', props: { ...base, sub: '已确认记住', selected: false, busy: true } },
];
