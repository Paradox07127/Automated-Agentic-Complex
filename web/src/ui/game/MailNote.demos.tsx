import type { MailNoteProps } from './MailNote';

export const MailNoteDemos: Array<{ name: string; props: MailNoteProps }> = [
  {
    name: 'chat',
    props: {
      title: '周报按项目分组，不按日期',
      kind: '约定',
      time: '今天 14:22',
      lead: '角色打算记住这一条。确认后，角色以后会照这条约定做。',
      quote: { title: '角色是从这里知道的', body: '你在对话里说：「按项目分组，不要按日期。」' },
      text: '周报按项目分组，不按日期',
      original: '周报按项目分组，不按日期',
      textLabel: '修改内容',
      onText: () => undefined,
    },
  },
];
