// Electron main for collaboration-panel.test.ts: the real CollaborationPanel with a stub agentd, driven by one JSON command per
// line of the harness's socket and answering one JSON line each; it quits when the socket closes. Its window never shows and the app takes no Dock icon.
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { app, BrowserWindow, protocol } from 'electron';
import type { PanelRequest } from '../src/common/capture.ts';
import { i18n } from '../src/common/i18n.ts';
import { Recorder } from '../src/common/recorder.ts';
import type { HelperPort, SharedVoicePress } from '../src/common/push-to-talk.ts';
import { SCHEME } from '../src/common/ui.ts';
import { uiServer } from '../src/main/ui-scheme.ts';
import { CollaborationPanel } from '../src/main/stream/panel.ts';
import type { UiLanguage } from '../../../protocol/i18n/language.mts';
import type { CollaborationState } from '../../../protocol/ui-bridge/desktop.mts';

export type Command =
  | { op: 'show'; language?: UiLanguage; standby?: boolean }
  /** 协作时一直听我说. */
  | { op: 'always'; on: boolean }
  /** A helper event of the microphone open now. */
  | { op: 'heard'; event: string; data: Record<string, unknown> }
  /** What the stub recogniser answers from now on. */
  | { op: 'words'; text: string }
  /** Her voice plays or stopped. */
  | { op: 'speaks'; on: boolean }
  /** Whether a press of the talk key now goes to the bar. */
  | { op: 'routes' }
  /** agentd's status for each later POST of `phase` (200 by default). */
  | { op: 'answer'; phase: string; status: number }
  | { op: 'notice'; code: string; request?: PanelRequest }
  /** `release`: answer the POSTs held for that phase right after the change, before the page can answer it. */
  | { op: 'state'; state: Partial<CollaborationState>; release?: string }
  /** Later POSTs of `phase` wait for `release`. */
  | { op: 'hold'; phase: string }
  /** Answers the held POSTs of `phase` and returns once everything they started without the page has run. */
  | { op: 'release'; phase: string }
  /** Whether the stub microphone opens; off, each draft the bar begins ends in an error. */
  | { op: 'mic'; open: boolean }
  /** The helper methods dictation has called. */
  | { op: 'helper' }
  /** The page has the keyboard, as a window of the front app has. */
  | { op: 'keyboard'; on: boolean }
  | { op: 'eval'; js: string }
  | { op: 'frame' }
  /** The card in the window, in DIP. */
  | { op: 'card' }
  /** The controls she acts on. */
  | { op: 'way'; targets: Electron.Rectangle[] }
  /** The user drags the window by that much. */
  | { op: 'drag'; x: number; y: number }
  /** Whether clicks pass through the whole window. */
  | { op: 'through' }
  | { op: 'posts' };

const [preload, web, data, address] = process.argv.slice(-4);
// Electron would show an uncaught error in a dialog on the user's screen.
process.on('uncaughtException', (e) => { console.error(e); app.exit(1); });
app.setPath('userData', data);
app.dock?.hide();
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
BrowserWindow.prototype.showInactive = function () {};
app.on('window-all-closed', () => {});

const posts: unknown[] = [];
const statuses = new Map<string, number>();
const held = new Map<string, (() => void)[]>();
const client = { json: async (_method: string, path: string, body?: { phase?: string }) => {
  posts.push({ path, body });
  const waiting = held.get(body?.phase ?? '');
  if (waiting) await new Promise<void>(resolve => waiting.push(resolve));
  return { status: statuses.get(body?.phase ?? '') ?? 200, body: {} };
} };
const release = async (phase: string) => {
  const waiting = held.get(phase) ?? [];
  held.delete(phase);
  for (const resolve of waiting) resolve();
  // Every stub answers in a microtask, so one macrotask later all the work the answers started has run.
  await new Promise(resolve => setImmediate(resolve));
};
const helper: string[] = [];
let micOpens = false, always = false, words = '', session: unknown;
const MIC: Record<string, unknown> = { 'permissions.status': { microphone: 'granted' }, 'speech.model': { state: 'ready' }, 'mic.start': {} };
const recorder = new Recorder({ helper: {
  request: (async (method: string, params?: Record<string, unknown>) => {
    helper.push(method);
    if (method === 'mic.start') session = params!.session;
    return micOpens ? { ok: true, result: MIC[method] ?? { text: words } } : { ok: false, error: { code: 'unsupported', message: '' } };
  }) as HelperPort['request'] },
  locale: null, device: () => '', downloading: () => false, offer: () => {}, changed: () => panel.refresh(), log: () => {} });
// The bar's button was tapped: silence ends the take.
recorder.keep = 'listening';
const serve = uiServer(web!);
const services = { preload, client: client as never, addon: null, avoid: () => [], pages: (request: Request) => serve(request.url),
  dictation: { recorder, locale: async () => 'zh-CN' }, listensOn: () => always, mayListen: () => true, check: () => {},
  press: (phase: string, _page: unknown, to: { share: SharedVoicePress }) => { if (phase === 'down') to.share('start'); return true; }, restart: async () => {},
  withdraw: (cause: string) => { posts.push({ path: 'withdraw:' + cause }); }, log: () => {}, draftTarget: () => null };
const panel: CollaborationPanel = new CollaborationPanel(services);
const win = () => (panel as unknown as { win: BrowserWindow }).win;
const ON: CollaborationState = { on: true, scope: 'window', phase: 'sharing', receiving: true, pending: 0,
  ended: null };

async function run(c: Command): Promise<unknown> {
  switch (c.op) {
    case 'show': {
      if (c.standby) return panel.show(null, 'window', true);
      await i18n.changeLanguage(c.language ?? 'zh-Hans');
      panel.show('session', 'window');
      const ready = () => (panel as unknown as { ready: boolean }).ready;
      for (let i = 0; i < 400 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 25));
      return ready();
    }
    case 'notice': panel.notice(c.code, c.request); return null;
    case 'state':
      panel.state({ ...ON, ...c.state });
      if (c.release) await release(c.release);
      return null;
    case 'hold': held.set(c.phase, []); return null;
    case 'release': await release(c.phase); return null;
    case 'mic': micOpens = c.open; return null;
    case 'helper': return helper;
    case 'always':
      always = c.on;
      panel.refresh();
      return null;
    case 'heard': recorder.event(c.event, { session, ...c.data }); return null;
    case 'words': words = c.text; return null;
    case 'speaks': panel.speaks(c.on); return null;
    case 'routes': return panel.press() !== null;
    case 'answer': statuses.set(c.phase, c.status); return null;
    case 'keyboard': {
      const { debugger: page } = win().webContents;
      if (!page.isAttached()) page.attach();
      return page.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: c.on });
    }
    case 'eval': return win().webContents.executeJavaScript(c.js);
    case 'frame': return { frame: win()?.getBounds() ?? null, mask: panel.bounds() };
    case 'card': return panel.card();
    case 'way': panel.makeWay(c.targets); return null;
    case 'drag': {
      const { x, y, width, height } = win().getBounds();
      win().setBounds({ x: x + c.x, y: y + c.y, width, height });
      return null;
    }
    case 'through': return (panel as unknown as { through: boolean }).through;
    case 'posts': return posts;
  }
}

void app.whenReady().then(() => {
  const socket = connect(address);
  socket.on('close', () => app.exit(0));
  createInterface({ input: socket }).on('line', line => {
    const c = JSON.parse(line) as Command & { id: number };
    run(c).then(value => ({ id: c.id, value }), (error: Error) => ({ id: c.id, error: String(error?.stack ?? error) }))
      .then(reply => socket.write(JSON.stringify(reply) + '\n'));
  });
});
