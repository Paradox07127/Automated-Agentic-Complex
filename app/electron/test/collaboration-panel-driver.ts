// Electron main for collaboration-panel.test.ts: the real CollaborationPanel with a stub agentd, driven by one JSON command per
// stdin line and answering one JSON line per command on stdout. Its window never shows and the app takes no Dock icon.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { app, BrowserWindow, protocol, screen } from 'electron';
import type { PanelRequest } from '../src/common/capture.ts';
import { i18n } from '../src/common/i18n.ts';
import { SCHEME } from '../src/common/ui.ts';
import { CollaborationPanel } from '../src/main/stream/panel.ts';
import type { CollaborationState } from '../src/main/stream/summary.ts';

export type Command =
  | { op: 'show'; lang: string; desktop: boolean }
  | { op: 'notice'; code: string; request?: PanelRequest }
  | { op: 'state'; state: Partial<CollaborationState> }
  | { op: 'standby' }
  | { op: 'eval'; js: string }
  | { op: 'frame' }
  | { op: 'move'; x: number; y: number }
  | { op: 'capture'; path: string }
  | { op: 'posts' }
  | { op: 'quit' };

const [preload, data] = process.argv.slice(-2);
app.setPath('userData', data);
app.dock?.hide();
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
BrowserWindow.prototype.showInactive = function () {};
app.on('window-all-closed', () => {});

const posts: unknown[] = [];
const client = { json: async (_method: string, path: string, body?: unknown) => {
  posts.push({ path, body });
  return { status: 200, body: {} };
} };
const panel = new CollaborationPanel(preload, client as never, null, () => {}, () => true, undefined, () => [],
  { restart: async () => { posts.push({ path: 'restart' }); } });
const win = () => (panel as unknown as { win: BrowserWindow }).win;
const ON: CollaborationState = { on: true, scope: 'window', phase: 'sharing', receiving: true, pending: 0, fps: 30, video: false,
  ended: null };

async function run(c: Command): Promise<unknown> {
  switch (c.op) {
    case 'show': {
      await i18n.changeLanguage(c.lang);
      panel.show('session', c.desktop);
      const ready = () => (panel as unknown as { ready: boolean }).ready;
      for (let i = 0; i < 400 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 25));
      return ready();
    }
    case 'notice': panel.notice(c.code, c.request); return null;
    case 'state': panel.state({ ...ON, ...c.state }); return null;
    case 'standby': panel.show(null, false, true); return null;
    case 'eval': return win().webContents.executeJavaScript(c.js);
    case 'frame': return { frame: panel.frame(), mask: panel.bounds(), area: screen.getDisplayMatching(panel.frame()!).workArea };
    case 'move': win().setPosition(c.x, c.y); return panel.frame();
    case 'capture': writeFileSync(c.path, (await win().webContents.capturePage()).toPNG()); return c.path;
    case 'posts': return posts;
    case 'quit': setImmediate(() => app.exit(0)); return null;
  }
}

void app.whenReady().then(() => {
  createInterface({ input: process.stdin }).on('line', line => {
    const c = JSON.parse(line) as Command & { id: number };
    run(c).then(value => ({ id: c.id, value }), (error: Error) => ({ id: c.id, error: String(error?.stack ?? error) }))
      .then(reply => process.stdout.write(JSON.stringify(reply) + '\n'));
  });
  process.stdout.write(JSON.stringify({ id: 0, value: 'ready' }) + '\n');
});
