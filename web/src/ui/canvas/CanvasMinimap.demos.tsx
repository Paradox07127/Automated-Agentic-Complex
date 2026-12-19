import type { CanvasMinimapProps } from './CanvasMinimap';

const items: CanvasMinimapProps['items'] = [
  { x: 34, y: 110, w: 186, h: 62, state: 'lit' },
  { x: 34, y: 186, w: 186, h: 62, state: 'lit' },
  { x: 350, y: 110, w: 186, h: 62, state: 'lit' },
  { x: 350, y: 186, w: 186, h: 62 },
  { x: 664, y: 110, w: 186, h: 62 },
  { x: 34, y: 490, w: 186, h: 62, state: 'lit' },
  { x: 350, y: 642, w: 186, h: 62, state: 'lock' },
];

export const CanvasMinimapDemos: Array<{ name: string; props: CanvasMinimapProps }> = [
  { name: 'whole', props: { items, view: { x: 0, y: 0, zoom: 0.8 }, size: { w: 900, h: 640 } } },
  { name: 'zoomed-in', props: { items, view: { x: -200, y: -100, zoom: 2 }, size: { w: 900, h: 640 } } },
];
