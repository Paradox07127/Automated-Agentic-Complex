import type { BubbleProps } from './Bubble';

export const BubbleDemos: Array<{ name: string; props: BubbleProps }> = [
  { name: 'kit', props: { name: '祀', children: '我看了你的终端，构建失败在第 42 行。' } },
  { name: 'her', props: { name: '祀', children: '我看了你的终端，构建失败在第 42 行。' } },
  { name: 'her-next', props: { name: '祀', first: false, children: 'tokens.css 少了一个分号，后面的变量全被吞掉了。' } },
  { name: 'me', props: { kind: 'me', children: '帮我补上吧' } },
  { name: 'think', props: { kind: 'think', name: '祀', children: '在看提交记录…' } },
  { name: 'long', props: { name: '祀', children: '改好了：Companion 58 条、agentd 41 条、渲染管线 29 条、其他 14 条。第二版已交付，请复核。我接着生成提交统计表：~/Documents/周报/2026-W44/commits-by-project-and-author.csv' } },
  { name: 'me-long', props: { kind: 'me', name: '我', children: '浅色主题下我的气泡也要看得清：先把周报的提交统计表生成出来，再发到群里。' } },
  { name: 'me-bare',props: { kind: 'me', head: false, children: '好，先这样' } },
];
