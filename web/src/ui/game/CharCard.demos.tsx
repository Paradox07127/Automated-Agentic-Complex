import { type CharCardProps, CharMeta } from './CharCard';

const noop = () => undefined;

export const CharCardDemos: Array<{ name: string; props: CharCardProps }> = [
  { name: 'home', props: { box: { width: 224, height: 76 }, name: '示例乙', en: 'Sample', doing: '正在看 Terminal', meta: <CharMeta outfit="夏装" fps="59" />, onClick: noop } },
  { name: 'compact', props: { box: { width: 320, height: 66 }, name: '示例乙', doing: '在桌面上 │ 空闲', compact: true, onClick: noop } },
  { name: 'outfit-only', props: { box: { width: 224, height: 76 }, name: '示例乙', doing: '正在看 Terminal', meta: <CharMeta outfit="夏装" />, onClick: noop } },
];
