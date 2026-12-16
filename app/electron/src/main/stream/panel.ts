import { screen, type BrowserWindow, type Rectangle } from 'electron';
import { PANEL_ACTION, PANEL_ROLE, PANEL_STATE, type PanelRequest } from '../../common/capture.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { i18n } from '../../common/i18n.ts';
import { ORIGIN } from '../../common/ui.ts';
import { captureBounds } from '../platform/index.ts';
import type { MacAddon } from '../preview/window.ts';
import { panelLocation } from './entry.ts';
import { isolated } from './media.ts';
import type { SharedVoicePress } from '../../common/push-to-talk.ts';
import type { CollaborationState } from './summary.ts';

// Never load web content or expose the general application bridge on this surface.
const html = `<!doctype html><html><head><style>
  *{box-sizing:border-box}
  body{margin:0;padding:9px 14px;color:#fafaf7;font:13px system-ui;color-scheme:dark;border-top:1px solid #686969;
    background:linear-gradient(110deg,#292a2b,transparent 65%),
    repeating-linear-gradient(120deg,#ffffff0e 0 1px,transparent 1px 5px) right top / 76px 100% no-repeat,#171819}
  body:after{content:'';position:fixed;inset:auto 14px 0;height:2px;background:linear-gradient(90deg,#fff100 10%,transparent 10% 11%,#ffffff40 11%,transparent)}
  header,form,#review,#manual{display:flex;align-items:center;gap:9px}
  header{height:33px;padding-bottom:6px;border-bottom:1px solid #ffffff30;-webkit-app-region:drag}
  b{display:flex;align-items:center;gap:10px;white-space:nowrap;font-size:14px}
  b:before{content:'';width:16px;height:16px;border-radius:50%;box-shadow:0 0 8px #fff10055;
    background:radial-gradient(#fff100 0 2px,#fff10023 3px 5px,#fff100 6px 8px,transparent 8px)}
  span{flex:1;min-width:0;max-height:28px;overflow:auto;overflow-wrap:anywhere;color:#dededb;font:12px/14px system-ui}
  form,#review,#manual{height:42px;margin-top:3px}
  button,textarea{min-width:0;border:1px solid #ffffff32;padding:6px 12px;border-radius:18px;font:inherit;background:#373839;color:inherit;-webkit-app-region:no-drag}
  button{flex:none;cursor:pointer}
  textarea{resize:none;flex:1;height:33px;line-height:19px;border-radius:5px;background:#0b0b0b}textarea::placeholder{color:#bfbfbc}
  button:hover{border-color:#fff100}button:disabled{opacity:.6}button:focus-visible,textarea:focus{outline:2px solid #fff100;outline-offset:1px}
  #send,#approve,#copy{background:#fff100;color:#101010;font-weight:650;padding-inline:18px}
  #send:hover,#approve:hover,#copy:hover{background:#fff67b}
  header button{font-size:12px;padding:3px 12px;background:#141415}
  b[data-wait]:before{box-shadow:none;filter:grayscale(1);opacity:.6}
  #voice[aria-pressed=true]{background:#fff100;color:#101010}
  #interrupt{color:#fff100;border-color:currentColor}
  #mic{touch-action:none;user-select:none}#mic[aria-pressed=true]{background:#a33238}
  [hidden]{display:none!important}
  #original{height:42px;font:12px/16px monospace;padding:0 8px;border-block:5px solid #0b0b0b;white-space:pre}
  #summary{flex:1;min-width:0;max-height:42px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/14px system-ui}
  #summary::-webkit-scrollbar{width:6px}
  #summary::-webkit-scrollbar-track{background:#101010}
  #summary::-webkit-scrollbar-thumb{background:#fff100;border-radius:3px}
  #summary:focus-visible{outline:1px solid #fff100}
  #proposal{flex:1.3}
  </style></head><body><header><b></b><span role="status"></span><button id="voice" hidden aria-pressed="false"></button><button id="interrupt" hidden></button><button id="end"></button></header>
  <form>
  <textarea id="request" rows="1" maxlength="2000" autocomplete="off"></textarea><button id="mic" type="button"></button><button id="send"></button></form>
  <div id="manual" hidden><textarea id="original" readonly></textarea><button id="dismiss"></button><button id="copy"></button></div>
  <div id="review" hidden><div id="summary" role="alert" tabindex="0"></div><textarea id="proposal" hidden maxlength="4000" rows="1"></textarea>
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
  private sharedVoice = false;
  private receiving = false;
  private handoff: Promise<boolean> | null = null;
  private readonly verifyFocus?: () => Promise<boolean>;
  private readonly changed: () => void;
  private readonly avoid: () => Rectangle[];
  private readonly voiceAvailable: () => boolean;
  private serial = 0;
  private external: { id: string; cancelled?: () => void } | null = null;
  private pending?: { code: string; request?: PanelRequest };
  private readonly preload: string;
  private readonly client: Pick<AgentdApi, 'json'>;
  private readonly addon: Pick<MacAddon, 'setPreventsActivation'> | null;
  constructor(preload: string, client: Pick<AgentdApi, 'json'>, addon: Pick<MacAddon, 'setPreventsActivation'> | null = null,
              changed: () => void = () => {}, voiceAvailable: () => boolean = () => false, verifyFocus?: () => Promise<boolean>,
              avoid: () => Rectangle[] = () => []) {
    this.avoid = avoid;
    this.verifyFocus = verifyFocus;
    this.changed = changed;
    this.voiceAvailable = voiceAvailable;
    this.preload = preload;
    this.client = client;
    this.addon = addon;
  }
  focus(): boolean {
    const win = this.win;
    if (!this.ready || !win || win.isDestroyed()) return false;
    win.show();
    win.focus();
    win.webContents.send(PANEL_STATE, 'focusPanel');
    return true;
  }

  state(s: CollaborationState) {
    if (s.receiving === this.receiving) return;
    this.receiving = s.receiving;
    if (this.ready && this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(PANEL_STATE, s.receiving ? 'viewOn' : 'viewOff');
    }
  }

  /** A frame can be dropped during a focus transition. It never gets an exception to the privacy checks. */
  holdingFocus() { return this.focused() || this.handoff !== null; }

  private returning(win: BrowserWindow) {
    const probe = this.verifyFocus;
    if (this.win !== win || !probe || this.handoff) return;
    const pending = this.handoff = (async () => {
      // Allow the compositor to restore the previously active editor. Every attempt is read-only.
      for (const ms of [16, 32, 64]) {
        await new Promise(resolve => setTimeout(resolve, ms));
        if (this.win !== win || win.isDestroyed()) return false;
        if (!win.isFocused() && await probe() && !win.isFocused()) return true;
      }
      return false;
    })().catch(() => false);
    void pending.then(() => { if (this.handoff === pending) this.handoff = null; });
  }

  voiceSelected() { return this.sharedVoice; }

  press(): SharedVoicePress | null {
    const win = this.win;
    if (!this.sharedVoice || !this.ready || !win || win.isDestroyed()) return null;
    let id = '';
    return (action, cancelled) => {
      if (win !== this.win || win.isDestroyed() || !this.sharedVoice) return cancelled?.();
      if (action === 'start') {
        if (this.external) return cancelled?.();
        id = String(++this.serial);
        this.external = { id, cancelled };
      } else {
        if (this.external?.id !== id) return;
        this.external = null;
      }
      const code = action === 'start' ? 'voiceBegin' : action === 'stop' ? 'voiceEnd' : 'voiceDiscard';
      win.webContents.send(PANEL_STATE, code, undefined, undefined, id);
    };
  }

  syncVoice() {
    const win = this.win;
    if (!this.ready || !win || win.isDestroyed()) return;
    const available = this.voiceAvailable();
    if (!available) this.voice(false);
    win.webContents.send(PANEL_STATE, available ? 'showShortcut' : 'hideShortcut');
  }

  private voice(on: boolean) {
    if (on === this.sharedVoice) return;
    if (!on && this.external) {
      this.win?.webContents.send(PANEL_STATE, 'voiceDiscard', undefined, undefined, this.external.id);
      this.external = null;
    }
    this.sharedVoice = on;
    this.changed();
  }

  focused() { return this.win?.isFocused() === true; }
  /** Protected panels can be absent from the system window list. Also mask their known bounds. */
  bounds() {
    const rect = this.frame();
    return rect && captureBounds(screen, rect);
  }
  frame() {
    const win = this.win;
    return win && !win.isDestroyed() ? win.getBounds() : null;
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
    this.handoff = null;
    this.receiving = this.ready = false;
    this.voice(false);
    this.pending = undefined;
    old?.destroy();
    if (!id) return;
    const win = this.win = isolated(this.preload, PANEL_ROLE, html, { width: 610, height: 98 }, worklet);
    this.addon?.setPreventsActivation(win.getNativeWindowHandle());
    // Leave the document centre open, especially when a draft and a source share the display.
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const [width, height] = win.getSize();
    const at = panelLocation(area, { width, height }, this.avoid());
    win.setPosition(at.x, at.y);
    const end = () => {
      if (this.win !== win) return;
      this.win = null;
      this.ready = false;
      this.voice(false);
      if (!win.isDestroyed()) win.destroy();
      void this.client.json('POST', '/live/input', { session_id: id, phase: 'end', mode: 'ask' }).catch(() => {});
    };
    win.setAlwaysOnTop(true, 'floating');
    win.setContentProtection(true);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    // On a non-activating panel Electron may deliver blur after the renderer has
    // already sent its commit. Establish this barrier synchronously before blur().
    const releaseFocus = () => {
      if (!win.isFocused()) return;
      this.returning(win);
      win.blur();
    };
    win.on('blur', () => this.returning(win));
    win.on('closed', end);
    win.webContents.once('render-process-gone', end);
    let chain = Promise.resolve(), queued = 0;
    win.webContents.ipc.on(PANEL_ACTION, (_event, data: Record<string, string>) => {
      if (win !== this.win) return;
      if (data.phase === 'voiceClosed') {
        if (this.external && this.external.id === data.press) {
          const { cancelled } = this.external;
          this.external = null;
          cancelled?.();
        }
        return;
      }
      if (data.phase === 'voice') {
        if (!this.ready || !this.voiceAvailable() || (data.target !== 'chat' && data.target !== 'panel')) return;
        this.voice(data.target === 'panel');
        win.webContents.send(PANEL_STATE, this.sharedVoice ? 'toPanel' : 'toChat');
        return;
      }
      // The panel is not the document. Release keyboard focus before audio setup so a
      // native focus probe can verify the editor while the microphone opens.
      if (data.phase === 'begin') releaseFocus();
      if (data.phase === 'end' || queued >= 48) { end(); return; }
      queued++;
      chain = chain.then(async () => {
        if (win !== this.win) return;
        // Give the previously focused editor its selection back before the helper checks the front window.
        if (data.phase === 'confirm' || data.phase === 'text' || data.phase === 'commit') {
          releaseFocus();
          if (this.handoff && !await this.handoff) {
            if (win === this.win) {
              if (data.phase === 'commit') await this.client.json('POST', '/live/input', { phase: 'discard', mode: data.mode, session_id: id });
              if (data.phase === 'confirm') await this.client.json('POST', '/live/input', { phase: 'decline', mode: data.mode, token: data.token, session_id: id });
              this.notice('no_live_window');
            }
            return;
          }
          if (win !== this.win) return;
        }
        const r = await this.client.json('POST', '/live/input', { ...data, session_id: id });
        if (win !== this.win) return;
        // Moving to Stop can already have interrupted this turn. Leave newer notices intact.
        if (data.phase === 'interrupt' && r.status === 409 && r.body?.error === 'stale_turn') return;
        if (r.status !== 200) this.notice(String(r.body?.error ?? 'failed'));
      }).catch(end).finally(() => { queued--; });
    });
    void win.loadURL(ORIGIN + '/isolated').then(() => {
      if (this.win !== win) return;
      const labels = i18n.t('appMain:collaboration', { returnObjects: true });
      win.webContents.send(PANEL_STATE, 'ready', { ...labels, desktop, receiving: this.receiving, voiceAvailable: this.voiceAvailable() });
      this.ready = true;
      if (this.pending) this.notice(this.pending.code, this.pending.request);
      this.pending = undefined;
      win.showInactive();
    }, end);
  }
}
