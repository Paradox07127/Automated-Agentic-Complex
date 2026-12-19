import { KitGlyph } from './KitGlyph';
import type { ItemSlotProps } from './ItemSlot';

export const ItemSlotDemos: Array<{ name: string; props: ItemSlotProps }> = [
  { name: 'new', props: { icon: <KitGlyph name="narrate" size={28} />, version: 'v2' } },
  { name: 'seen', props: { icon: <KitGlyph name="hubdata" size={28} />, version: 'v1', seen: true } },
  { name: 'bad', props: { icon: <KitGlyph name="narrate" size={28} />, version: 'v3', bad: true } },
];
