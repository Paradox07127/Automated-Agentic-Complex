// Electron main for collaboration-panel.test.ts: the real CollaborationPanel with a stub agentd, driven by one JSON command per
// stdin line and answering one JSON line per command on stdout. Its window never shows and the app takes no Dock icon.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { app, BrowserWindow, protocol, screen } from 'electron';
import type { PanelRequest } from '../src/common/capture.ts';
import { i18n } from '../src/common/i18n.ts';
import { SCHEME } from '../src/common/ui.ts';
import type { DictationPorts } from '../src/main/stream/dictation.ts';
import { CollaborationPanel } from '../src/main/stream/panel.ts';
import type { CollaborationState } from '../src/main/stream/summary.ts';

export type Command =
  /** `dictation` false opens the bar without dictation; `state` arrives before the page has loaded. */
  | { op: 'show'; lang: string; desktop: boolean; dictation?: boolean; state?: Partial<CollaborationState> }
  /** agentd's status for each later POST of `phase` (200 by default). */
  | { op: 'answer'; phase: string; status: number }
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
const statuses = new Map<string, number>();
const client = { json: async (_method: string, path: string, body?: { phase?: string }) => {
  posts.push({ path, body });
  return { status: statuses.get(body?.phase ?? '') ?? 200, body: {} };
} };
/** A microphone that never opens: each draft the bar begins ends in an error. */
const DICTATION: DictationPorts = {
  request: async () => ({ ok: false, error: { code: 'unsupported' } }), locale: async () => 'zh-CN', device: () => '', missing: () => {},
};
const services = { dictation: DICTATION as DictationPorts | undefined, restart: async () => { posts.push({ path: 'restart' }); },
  withdraw: (cause: string) => { posts.push({ path: 'withdraw:' + cause }); } };
const panel = new CollaborationPanel(preload, client as never, null, () => {}, () => true, undefined, () => [], services);
const win = () => (panel as unknown as { win: BrowserWindow }).win;
const ON: CollaborationState = { on: true, scope: 'window', phase: 'sharing', receiving: true, pending: 0, fps: 30, video: false,
  ended: null };

async function run(c: Command): Promise<unknown> {
  switch (c.op) {
    case 'show': {
      await i18n.changeLanguage(c.lang);
      services.dictation = c.dictation === false ? undefined : DICTATION;
      panel.show('session', c.desktop);
      if (c.state) panel.state({ ...ON, ...c.state });
      const ready = () => (panel as unknown as { ready: boolean }).ready;
      for (let i = 0; i < 400 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 25));
      return ready();
    }
    case 'notice': panel.notice(c.code, c.request); return null;
    case 'state': panel.state({ ...ON, ...c.state }); return null;
    case 'answer': statuses.set(c.phase, c.status); return null;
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
