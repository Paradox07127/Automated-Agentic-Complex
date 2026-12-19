// The game's UI sprites the app carries: white templates under game-ui/kit/ of the page's origin, which ui CSS masks and
// tints under html[data-kit]. The public build has none, so the pieces keep their own drawing there.
const ROOT = '/game-ui/kit/';

const kitPath = (file: string) => new URL(file, new URL(ROOT, window.location.href)).href;

/** The URL of the sprite `name` under game-ui/kit/. */
export const kitUrl = (name: string) => kitPath(`${name}.png`);

/** Sets html[data-kit] once game-ui/kit/kit.json reads as an object. Only inside the app: a plain browser has no kit, and a
 *  404 would log a console error. */
export async function loadKit(): Promise<void> {
  if (window.agenticComplex == null) return;
  const doc: unknown = await fetch(kitPath('kit.json'))
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (typeof doc === 'object' && doc !== null && !Array.isArray(doc)) document.documentElement.dataset.kit = '';
}
