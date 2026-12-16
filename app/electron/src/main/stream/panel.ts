import { screen, type BrowserWindow } from 'electron';
import { PANEL_ACTION, PANEL_ROLE, PANEL_STATE, type PanelRequest } from '../../common/capture.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { i18n } from '../../common/i18n.ts';
import { ORIGIN } from '../../common/ui.ts';
import { captureBounds } from '../platform/index.ts';
import type { MacAddon } from '../preview/window.ts';
import { isolated } from './media.ts';

// Never load web content or expose the general application bridge on this surface.
const html = `<!doctype html><html><head><style>
  *{box-sizing:border-box}body{margin:0;padding:10px 13px;background:#202224;color:#f4f4ef;font:13px system-ui}
  header,form{display:flex;align-items:center;gap:9px}header{height:29px;-webkit-app-region:drag}
  b{font-size:13px}b:before{content:'';display:inline-block;width:8px;height:8px;background:#ffd910;border-radius:50%;margin-right:7px}
  span{flex:1;color:#c6cacd;font-size:12px}form{margin-top:7px}
  button,select,textarea{min-width:0;border:0;padding:7px 10px;border-radius:8px;font:inherit;background:#383c3f;color:inherit;-webkit-app-region:no-drag}
  textarea{resize:none;flex:1;height:33px;line-height:19px;background:#131517}textarea::placeholder{color:#b4b6b8}
  button{cursor:pointer}button:hover{background:#53585a}button:disabled{opacity:.6}button:focus-visible,textarea:focus,select:focus{outline:2px solid #ffd910}
  #send{background:#ffe100;color:#171717;font-weight:650}#end{border-radius:18px;font-size:12px;padding:4px 11px}
  #mic{touch-action:none;user-select:none}#mic[aria-pressed=true]{background:#a33238}
  [hidden]{display:none!important}#review,#manual{display:flex;gap:9px;align-items:center;margin-top:7px}
  #original{height:42px;font:12px/16px monospace;padding:0 8px;border-block:5px solid #131517;white-space:pre}
  #summary{flex:1;min-width:0;max-height:42px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;line-height:19px}
  #proposal{flex:1.3}
  #approve{background:#ffe100;color:#171717;font-weight:650}header span{min-width:0}
  </style></head><body><header><b></b><span role="status"></span><button id="end"></button></header>
  <form><select><option value="ask"></option><option value="guide"></option><option value="act"></option></select>
  <textarea id="request" rows="1" maxlength="2000" autocomplete="off"></textarea><button id="mic" type="button"></button><button id="send"></button></form>
  <div id="manual" hidden><textarea id="original" readonly></textarea><button id="dismiss"></button><button id="copy"></button></div>
  <div id="review" hidden><div id="summary" role="alert"></div><textarea id="proposal" hidden maxlength="4000" rows="1"></textarea>
    <button id="decline"></button><button id="approve"></button></div>
  </body></html>`;

// 40 ms of mono PCM16 at the Realtime input rate. No microphone stream exists until the user requests one.
const worklet = `registerProcessor("live-pcm", class extends AudioWorkletProcessor {
  buffer = new Int16Array(960);
  offset = 0;
  constructor() {
    super();
    this.port.onmessage = () => {
      if (this.offset) this.port.postMessage(this.buffer.slice(0, this.offset));
      this.port.postMessage(null);
    };
  }
  process(inputs) {
    for (const value of inputs[0]?.[0] ?? []) {
      this.buffer[this.offset++] = Math.round(Math.max(-1, Math.min(1, value)) * 32767);
      if (this.offset === this.buffer.length) {
        this.port.postMessage(this.buffer);
        this.offset = 0;
      }
    }
    return true;
  }
})`;

export class CollaborationPanel {
  private win: BrowserWindow | null = null;
  private ready = false;
  private pending?: { code: string; request?: PanelRequest };
  private readonly preload: string;
  private readonly client: Pick<AgentdApi, 'json'>;
  private readonly addon: Pick<MacAddon, 'setPreventsActivation'> | null;
  constructor(preload: string, client: Pick<AgentdApi, 'json'>, addon: Pick<MacAddon, 'setPreventsActivation'> | null = null) {
    this.preload = preload;
    this.client = client;
    this.addon = addon;
  }
  focused() { return this.win?.isFocused() === true; }
  /** Protected panels can be absent from the system window list. Also mask their known bounds. */
  bounds() {
    const win = this.win;
    return win && !win.isDestroyed() ? captureBounds(screen, win.getBounds()) : null;
  }
  notice(code: string, request?: PanelRequest) {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (!this.ready) { this.pending = { code, request }; return; }
    // Its privacy mask must be stationary. Resizing on review would invalidate the very grant being checked.
    win.webContents.send(PANEL_STATE, code, undefined, request);
  }

  show(id: string | null, desktop: boolean) {
    const old = this.win;
    this.win = null;
    this.ready = false;
    this.pending = undefined;
    old?.destroy();
    if (!id) return;
    const win = this.win = isolated(this.preload, PANEL_ROLE, html, { width: 610, height: 98 }, worklet);
    this.addon?.setPreventsActivation(win.getNativeWindowHandle());
    // Leave the document centre open, especially when a draft and a source share the display.
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const [width, height] = win.getSize();
    win.setPosition(area.x + Math.max(0, Math.floor((area.width - width) / 2)),
      area.y + Math.max(0, area.height - height - 12));
    const end = () => {
      if (this.win !== win) return;
      this.win = null;
      if (!win.isDestroyed()) win.destroy();
      void this.client.json('POST', '/live/input', { session_id: id, phase: 'end', mode: 'ask' }).catch(() => {});
    };
    win.setAlwaysOnTop(true, 'floating');
    win.setContentProtection(true);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.on('closed', end);
    win.webContents.once('render-process-gone', end);
    let chain = Promise.resolve(), queued = 0;
    win.webContents.ipc.on(PANEL_ACTION, (_event, data: Record<string, string>) => {
      if (win !== this.win) return;
      if (data.phase === 'end' || queued >= 48) { end(); return; }
      queued++;
      chain = chain.then(async () => {
        if (win !== this.win) return;
        // Give the previously focused editor its selection back before the helper checks the front window.
        if (win.isFocused() && (data.phase === 'confirm' ||
            (data.mode === 'act' && (data.phase === 'text' || data.phase === 'commit')))) win.blur();
        const r = await this.client.json('POST', '/live/input', { ...data, session_id: id });
        if (win !== this.win) return;
        if (r.status !== 200) this.notice(String(r.body?.error ?? 'failed'));
        else if (data.phase === 'text' || data.phase === 'commit') this.notice('sent');
      }).catch(end).finally(() => { queued--; });
    });
    void win.loadURL(ORIGIN + '/isolated').then(() => {
      if (this.win !== win) return;
      const labels = i18n.t('appMain:collaboration', { returnObjects: true });
      win.webContents.send(PANEL_STATE, 'ready', { ...labels, desktop });
      this.ready = true;
      if (this.pending) this.notice(this.pending.code, this.pending.request);
      this.pending = undefined;
      win.showInactive();
    }, end);
  }
}
