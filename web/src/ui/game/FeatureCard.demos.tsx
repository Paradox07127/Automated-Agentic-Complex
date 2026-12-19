import type { FeatureCardProps } from './FeatureCard';

export const FeatureCardDemos: Array<{ name: string; props: FeatureCardProps }> = [
  { name: 'on', props: { title: '屏幕识读', titleId: 'fc-demo-on', info: '按快捷键时读一次屏幕。', control: null, desc: '按快捷键，让角色读一次当前屏幕、选中的文字或剪贴板。', facts: [{ label: '屏幕录制', tone: 'ok' }, { label: '送出：截图' }, { label: '⌃⌥L' }], on: true } },
  { name: 'off', props: { title: '电脑操作', titleId: 'fc-demo-off', info: '在你允许的窗口里替你点击和输入。', control: null, desc: '在你允许的窗口里，角色替你点击和输入。', facts: [{ label: '辅助功能', tone: 'ok' }, { label: '模型用量较高', tone: 'need' }], on: false } },
];
