import type { CanvasZoomBarProps } from './CanvasZoomBar';

const noop = () => undefined;

export const CanvasZoomBarDemos: Array<{ name: string; props: CanvasZoomBarProps }> = [
  { name: 'default', props: { zoom: 1, onZoom: noop, onArrange: noop, onFit: noop } },
  { name: 'zoomed-out', props: { zoom: 0.5, onZoom: noop, onArrange: noop, onFit: noop } },
  { name: 'editor', props: { look: 'editor', zoom: 1, onZoom: noop, onFit: noop } },
];
