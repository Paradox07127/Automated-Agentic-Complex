import type { CharacterArtProps } from './CharacterArt';

const HEAD =
  'data:image/svg+xml,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 38 53"><rect width="38" height="53" fill="#3a3b3e"/><circle cx="19" cy="16" r="10" fill="#b3b3b3"/></svg>');

export const CharacterArtDemos: Array<{ name: string; props: CharacterArtProps }> = [
  { name: 'head', props: { src: HEAD, kind: 'head', w: 40, h: 40 } },
  { name: 'placeholder', props: { kind: 'head', w: 40, h: 40 } },
  { name: 'initial', props: { name: '「大肥鱼」', kind: 'head', w: 40, h: 40 } },
  // No portrait: the game's empty thumbnail at the wardrobe cell's size.
  { name: 'empty-portrait', props: { kind: 'portrait', w: 138, h: 128 } },
];
