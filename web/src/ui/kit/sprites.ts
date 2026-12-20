// The game's UI sprites the app carries: white templates under game-ui/kit/ of the page's origin, which ui CSS masks and
// tints under html[data-kit]. The public build has none, so the pieces keep their own drawing there.
const ROOT = '/game-ui/kit/';

const kitPath = (file: string) => new URL(file, new URL(ROOT, window.location.href)).href;

/** The URL of the sprite `name` under game-ui/kit/. */
export const kitUrl = (name: string) => kitPath(`${name}.png`);

/** Sets html[data-kit] once a kit sprite loads. Only inside the app: a plain browser has no kit, and a 404 would log a console
 *  error. An image, not a fetch: the app's pages run under `connect-src 'none'`. */
export async function loadKit(): Promise<void> {
  if (window.agenticComplex == null) return;
  const loaded = await new Promise<boolean>((done) => {
    const probe = new Image();
    probe.onload = () => done(true);
    probe.onerror = () => done(false);
    probe.src = kitUrl('mission_icon');
  });
  if (loaded) document.documentElement.dataset.kit = '';
}
