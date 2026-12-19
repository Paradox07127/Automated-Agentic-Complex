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
  {
    name: 'editor',
    props: {
      look: 'editor',
      items: [
        { id: 'n1', x: 152, y: 36, w: 108, h: 66 },
        { id: 'n2', x: 292, y: 36, w: 108, h: 66 },
        { id: 's1', x: 432, y: 254, w: 108, h: 66, shape: 'gap' },
      ],
      selected: 'n2',
      view: { x: 0, y: 0, zoom: 1 },
      size: { w: 824, h: 536 },
    },
  },
];
