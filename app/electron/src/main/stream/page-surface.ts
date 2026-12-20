import { textColumn } from './page-type.ts';
import type { NativeImage, nativeImage } from 'electron';
import type { Annotation } from '../../common/annotations.ts';
import type { Rect } from '../../common/attention.ts';
import { contains, withinView, type Picture } from '../../common/capture.ts';
import type { InlineSpace, PageTypography } from '../../../../../protocol/ui-bridge/annotations.mts';

export interface PageSurface {
  picture: Pick<Picture, 'data' | 'width' | 'height' | 'views'>;
  screens: Rect[];
  target: { windowId: number; bounds: Rect } | null;
}

export interface PageAnchor { window_id?: number; rect: { x: number; y: number } }
export interface PageFit { style: Partial<PageTypography>; space?: InlineSpace }

/** Map a window-relative or absolute anchor back into the permitted composite. */
function anchor(a: PageAnchor, { picture, screens, target }: PageSurface) {
  if (a.window_id !== undefined && a.window_id !== target?.windowId) return null;
  const origin = a.window_id === undefined ? null : target!.bounds;
  const point = { x: a.rect.x + (origin?.x ?? 0), y: a.rect.y + (origin?.y ?? 0), width: 1, height: 1 };
  const index = screens.findIndex(screen => contains(screen, point));
  if (index < 0) return null;
  const view = picture.views?.[index] ?? (screens.length === 1
    ? { x: 0, y: 0, width: picture.width, height: picture.height } : null);
  if (!view) return null;
  const { x, y } = withinView(point, screens[index], view);
  // Stay inside the selected tile, away from seams and unrelated displays.
  const patch = { x: Math.floor(x), y: Math.floor(y), width: 9, height: 9 };
  if (!contains(view, patch)) return null;
  const screen = screens[index];
  // Never borrow the typography of an adjacent window or another display.
  const bounds = origin ? withinView(origin, screen, view) : view;
  const left = Math.ceil(Math.max(view.x, bounds.x, x - 400));
  const top = Math.ceil(Math.max(view.y, bounds.y, y - 280));
  const right = Math.floor(Math.min(view.x + view.width, bounds.x + bounds.width, x + 760));
  const bottom = Math.floor(Math.min(view.y + view.height, bounds.y + bounds.height, y + 200));
  const region = { x: left, y: top, width: right - left, height: bottom - top };
  if (!contains(region, patch)) return null;
  return { patch, region, x: x - left, y: y - top, sx: screen.width / view.width, sy: screen.height / view.height };
}

/** Electron returns opaque BGRA on both supported platforms. Ignore texture and isolated anomalous pixels. */
function uniformPaper(image: NativeImage, patch: Rect): string | undefined {
  const pixels = image.crop(patch).toBitmap();
  if (pixels.length !== patch.width * patch.height * 4) return;
  const channels: number[][] = [[], [], []];
  for (let i = 0; i < pixels.length; i += 4) {
    for (let c = 0; c < 3; c++) channels[c].push(pixels[i + 2 - c]);
  }
  for (const channel of channels) {
    channel.sort((a, b) => a - b);
    if (channel[72] - channel[8] > 12) return;
  }
  return '#' + channels.map(c => c[40].toString(16).padStart(2, '0')).join('');
}

/** Only measurements can survive until speech. No text, native image or crop is retained. */
export function measurePage(a: PageAnchor, surface: PageSurface, decode: () => NativeImage): PageFit | undefined {
  const sample = anchor(a, surface);
  if (!sample) return;
  const { region, patch, x, y, sx, sy } = sample;
  const image = decode();
  const { width, height } = image.getSize();
  if (width !== surface.picture.width || height !== surface.picture.height) return;
  const paper = uniformPaper(image, patch);
  if (!paper) return;
  const column = region.width >= 96 && region.height >= 64
    ? textColumn(image.crop(region).toBitmap(), region.width, region.height, x, y, paper) : null;
  if (!column) return { style: { paper } };
  const { style, space } = column;
  return { style: { paper, ...style }, space: {
    x: (space.x - x) * sx, y: (space.y - y) * sy, width: space.width * sx, height: space.height * sy,
    above: space.above * sy, size: space.size * sy, lineHeight: space.lineHeight * sy,
  } };
}

/** Decode only when a new inline annotation arrives. Never send the bitmap to the annotation page. */
export function matchPage(list: Annotation[], previous: Annotation[], surface: PageSurface | null,
  decoder: Pick<typeof nativeImage, 'createFromBuffer'>, prepared?: (a: PageAnchor) => PageFit | undefined): Annotation[] {
  let image: NativeImage | undefined;
  return list.map(a => {
    if (a.typography?.layout !== 'inline') return a;
    const prior = previous.find(old => old.id === a.id && old.window_id === a.window_id && old.text === a.text);
    if (prior?.typography && prior.rect.x === a.rect.x && prior.rect.y === a.rect.y) {
      return { ...a, typography: prior.typography, ...(prior.space && { space: prior.space }) };
    }
    const fit = prepared?.(a) ?? (surface ? measurePage(a, surface,
      () => image ??= decoder.createFromBuffer(Buffer.from(surface.picture.data, 'base64'))) : undefined);
    return fit ? { ...a, typography: { ...a.typography, ...fit.style }, ...(fit.space && { space: fit.space }) } : a;
  });
}
