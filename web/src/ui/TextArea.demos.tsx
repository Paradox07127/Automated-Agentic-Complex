import type { TextAreaProps } from './TextArea';

export const TextAreaDemos: Array<{ name: string; props: TextAreaProps }> = [
  { name: 'empty', props: { label: '要求', value: '', placeholder: '要做什么，做到什么程度？' } },
  { name: 'filled', props: { label: '内容', value: '周五下午不开会。\n周报在周一上午发。', maxLength: 500 } },
  { name: 'auto-grow-long', props: { label: '消息', value: '第一行\n第二行\n第三行\n第四行\n第五行\n第六行，超出五行后在框内滚动', autoGrow: true } },
  { name: 'disabled', props: { label: '指令', value: '', placeholder: '交给后台作业执行的说明', disabled: true } },
  { name: 'capsule', props: { label: '消息', value: '', placeholder: '对管理员说…', autoGrow: true, look: 'capsule' } },
];
