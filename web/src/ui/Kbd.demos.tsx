import type { KbdProps } from './Kbd';

export const KbdDemos: Array<{ name: string; props: KbdProps }> = [
  { name: 'esc', props: { children: 'ESC' } },
  { name: 'cmdk', props: { children: '⌘K' } },
  { name: 'enter', props: { children: '⏎' } },
  { name: 'chord', props: { children: '⌃⌥A' } },
  { name: 'lg', props: { children: 'Q', size: 'lg' } },
  { name: 'hud', props: { children: 'esc', hud: true } },
  { name: 'paper', props: { variant: 'bar', paper: true, items: [{ keys: ['↑', '↓'], label: '选择' }, { keys: ['↩'], label: '打开' }, { keys: ['ESC'], label: '关闭' }] } },
  {
    name: 'bar',
    props: {
      variant: 'bar',
      items: [
        { keys: ['Q', 'E'], label: '切页签' },
        { keys: ['1', '5'], label: '直达页签' },
        { keys: ['Space'], label: '暂停', more: true },
        { keys: ['esc'], label: '主页' },
      ],
    },
  },
  { name: 'bar-chord', props: { variant: 'bar', items: [{ keys: ['⌘', '⇧', 'K'], label: '搜索' }, { keys: ['↑', '↓'], label: '选择' }, { keys: ['⏎'], label: '打开' }] } },
];
