// The game's UI sprites the app carries: white templates under game-ui/kit/ of the page's origin, which ui CSS masks and
// tints under html[data-kit]. The public build has none, so the pieces keep their own drawing there.
const ROOT = '/game-ui/kit/';

/** Sets html[data-kit] once a kit sprite loads. Only inside the app: a plain browser has no kit, and a 404 would log a console
 *  error. */
export async function loadKit(): Promise<void> {
  if (window.agenticComplex == null) return;
  const loaded = await new Promise<boolean>((done) => {
    const probe = new Image();
    probe.onload = () => done(true);
    probe.onerror = () => done(false);
    probe.src = new URL('mission_icon.png', new URL(ROOT, window.location.href)).href;
  });
  if (loaded) document.documentElement.dataset.kit = '';
}
