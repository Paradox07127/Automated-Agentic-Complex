// The user's avatar: a picture of theirs or of the game's, and a frame of the game's round it.
import { type QueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import { SAVED_QUERY, useSavedSettings } from './settings';

/** How many game-ui/avatar has of each. */
const AVATARS = 22;
const FRAMES = 30;
const numbers = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));

const OWN = /^own-\d+$/;
const PIXELS = 256;

/** A build without the game's art offers the user's own picture only. */
export const gameAvatars = () => (document.documentElement.hasAttribute('data-kit') ? { pictures: numbers(AVATARS), frames: numbers(FRAMES) } : { pictures: [], frames: [] });

export const pictureUrl = (id: string) => (OWN.test(id) ? `/user-avatar/${id}.webp` : `/game-ui/avatar/${id}.webp`);
export const frameUrl = (id: string) => `/game-ui/avatar/frame-${id}.webp`;

/** The ids chosen; '' for none, or for one this build does not have. */
export function useUserAvatar(): { picture: string; own: boolean; frame: string } {
  const saved = useSavedSettings().data, game = gameAvatars();
  const picture = String(saved?.userAvatar ?? ''), frame = String(saved?.userAvatarFrame ?? ''), own = OWN.test(picture);
  return { picture: own || game.pictures.includes(picture) ? picture : '', own, frame: game.frames.includes(frame) ? frame : '' };
}

/** The middle square of a picture as a small WebP, in base64; null when it cannot be read. */
async function middleSquare(file: File): Promise<string | null> {
  const image = await createImageBitmap(file).catch(() => null);
  if (!image) return null;
  const side = Math.min(image.width, image.height), canvas = document.createElement('canvas');
  canvas.width = canvas.height = PIXELS;
  const g = canvas.getContext('2d')!;
  g.imageSmoothingQuality = 'high';
  g.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, PIXELS, PIXELS);
  image.close();
  return canvas.toDataURL('image/webp', 0.9).split(',')[1]!;
}

/** Null when the picture cannot be read. */
export async function saveOwnAvatar(client: QueryClient, file: File) {
  const picture = await middleSquare(file);
  if (picture === null) return null;
  const reply = await getBridge().settings.saveOwnAvatar(picture);
  await client.invalidateQueries({ queryKey: SAVED_QUERY.queryKey });
  return reply;
}
