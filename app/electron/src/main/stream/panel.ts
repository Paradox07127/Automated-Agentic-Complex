import { screen, type BrowserWindow, type Rectangle } from 'electron';
import { PANEL_ACTION, PANEL_DRAFT, PANEL_ROLE, PANEL_STATE, type PanelRequest } from '../../common/capture.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { i18n } from '../../common/i18n.ts';
import { ORIGIN } from '../../common/ui.ts';
import { captureBounds, releaseKeyWindow } from '../platform/index.ts';
import type { MacAddon } from '../preview/window.ts';
import { PanelDictation, type DictationPorts } from './dictation.ts';
import { panelLocation } from './entry.ts';
import { isolated } from './media.ts';
import type { SharedVoicePress } from '../../common/push-to-talk.ts';
import type { CollaborationState } from './summary.ts';

// Never load web content or expose the general application bridge on this surface.
// One row at rest; a card or a reply takes a line above it and a draft grows the input, both upwards from the bottom edge.
const html = `<!doctype html><html><head><style>
  *{box-sizing:border-box}
  html,body{height:100%}
  body{margin:0;display:flex;flex-direction:column;justify-content:flex-end;color:#fafaf7;font:13px system-ui;color-scheme:dark;
    background:linear-gradient(110deg,#292a2b,transparent 65%),
    repeating-linear-gradient(120deg,#ffffff0e 0 1px,transparent 1px 5px) right top / 76px 100% no-repeat,#171819}
  body:after{content:'';position:fixed;inset:auto 10px 0;height:2px;background:linear-gradient(90deg,#fff100 10%,transparent 10% 11%,#ffffff40 11%,transparent)}
  main{flex:none;display:grid;grid-template-columns:auto minmax(0,auto) auto minmax(min-content,1fr) auto auto auto auto auto;align-items:end;
    padding:7px 10px 8px;border-top:1px solid #686969;-webkit-app-region:drag}
  main>*{grid-row:2;margin-left:6px}
  b{grid-column:1;margin:0;display:flex;align-items:center;width:16px;height:30px;font-size:0}
  b:before{content:'';flex:none;width:16px;height:16px;border-radius:50%;
    background:radial-gradient(#fff100 0 2px,#fff10023 3px 5px,#fff100 6px 8px,transparent 8px)}
  b[data-wait]:before{filter:grayscale(1);opacity:.6}
  main>span{grid-column:2;margin-left:8px;min-width:0;max-width:9.5em;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;
    color:#dededb;font:12px/30px system-ui}
  main>span:empty{margin:0}
  main:has(>form[hidden])>span{max-width:none}
  main:has(#request:not(:placeholder-shown))>span{max-width:5em}
  main>span[data-progress]{color:#fff100}
  body[data-recording] main>span,main:has(>#interrupt:not([hidden])):has(#request:not(:placeholder-shown))>span{
    position:absolute;width:1px;height:1px;clip-path:inset(50%)}
  #meter{grid-column:3;display:flex;align-items:center;gap:6px;height:30px;color:#fff100;font:600 12px system-ui;font-variant-numeric:tabular-nums}
  #wave{display:flex;align-items:center;gap:1px;height:22px}
  #wave i{width:2px;background:currentColor;border-radius:1px;height:2px;opacity:.35;transition:height 60ms ease-out}
  form{grid-column:4;display:flex;align-items:end;gap:6px}
  #cancel{grid-column:5}#voice{grid-column:6}#interrupt{grid-column:7}kbd{grid-column:8}#end{grid-column:9}
  kbd{align-self:center;padding:0 4px;border:1px solid #ffffff32;border-radius:4px;font:11px/16px system-ui;color:#bfbfbc;white-space:nowrap}
  button,textarea{min-width:0;border:1px solid #ffffff32;font:inherit;color:inherit;-webkit-app-region:no-drag}
  button{flex:none;height:30px;padding:0 12px;border-radius:15px;font-size:12px;white-space:nowrap;background:#373839;cursor:pointer}
  textarea{resize:none;flex:1;padding:5px 10px;line-height:18px;border-radius:8px;background:#0b0b0b}
  textarea::placeholder{color:#bfbfbc}
  #field{position:relative;display:flex;flex:1 1 100px;width:100px}
  #request{height:30px;max-height:66px}#request::placeholder{color:transparent;font-size:0}
  #field:has(>#request:placeholder-shown):before{content:attr(data-prompt);position:absolute;inset:6px 11px auto;line-height:18px;
    color:#bfbfbc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none}
  #request:read-only{color:#fff9b3;border-color:#fff10077}
  button:hover{border-color:#fff100}button:disabled{opacity:.6}button:focus-visible,textarea:focus{outline:2px solid #fff100;outline-offset:1px}
  #send,#mic,#voice,#end{display:grid;place-items:center;width:30px;padding:0}
  button svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
  #send,#approve,#copy,#restart{background:#fff100;color:#101010;font-weight:650}
  #send:hover,#approve:hover,#copy:hover{background:#fff67b}
  #mic{touch-action:none;user-select:none}#mic[data-opening]{border-color:#fff100;color:#fff100}#mic[aria-pressed=true]{background:#a33238}
  #voice[aria-pressed=true]{background:#fff100;color:#101010}
  #interrupt{color:#fff100;border-color:currentColor;background:#141415}
  #cancel{color:#fff100;background:#141415}
  #end{background:#141415}#end .close,main:has(>#standby:not([hidden])) #end .stop{display:none}
  main:has(>#standby:not([hidden])) #end .close{display:block}
  #standby,#manual,#review,main>span[data-reply]{grid-row:1;grid-column:1/-1;margin:0 0 6px;-webkit-app-region:no-drag}
  main>span[data-reply]{max-width:none;max-height:72px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;text-overflow:clip;
    padding:4px 8px;border-left:2px solid #fff100;background:#0b0b0b99;font:12px/16px system-ui;color:#fff9b3;cursor:text;user-select:text}
  #standby,#manual{display:flex;align-items:end;gap:6px}
  #standby span{flex:1;min-width:0;overflow-wrap:anywhere;color:#dededb;font:12px/16px system-ui}
  #original{height:60px;font:12px/16px monospace;padding:5px 8px;white-space:pre-wrap;overflow-wrap:anywhere}
  #review{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:end;gap:6px}
  #review:has(>#proposal:not([hidden]))>#summary{grid-column:1/-1}
  #summary{max-height:64px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/16px system-ui}
  #summary::-webkit-scrollbar,main>span::-webkit-scrollbar{width:6px}
  #summary::-webkit-scrollbar-track,main>span::-webkit-scrollbar-track{background:#101010}
  #summary::-webkit-scrollbar-thumb,main>span::-webkit-scrollbar-thumb{background:#fff100;border-radius:3px}
  #summary:focus-visible{outline:1px solid #fff100}
  #proposal{height:48px}
  @media(prefers-reduced-motion:reduce){#wave i{transition:none}}
  [hidden]{display:none!important}
  </style></head><body><main><b role="img"></b><span role="status"></span>
    <div id="meter" hidden><div id="wave" aria-hidden="true"></div><time></time></div>
    <form><div id="field"><textarea id="request" rows="1" maxlength="2000" autocomplete="off"></textarea></div>
      <button id="send"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/></svg></button>
      <button id="mic" type="button"><svg aria-hidden="true" viewBox="0 0 16 16"><rect x="5.5" y="1.5" width="5" height="8" rx="2.5"/><path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2"/></svg></button></form>
    <button id="cancel" hidden></button>
    <button id="voice" hidden aria-pressed="false"><svg aria-hidden="true" viewBox="0 0 16 16"><rect x="1.5" y="4" width="13" height="8" rx="2"/><path d="M4.5 7h.5M7.5 7h1M11 7h.5M5.5 9.5h5"/></svg></button>
    <button id="interrupt" hidden></button><kbd hidden>Esc</kbd>
    <button id="end"><svg class="stop" aria-hidden="true" viewBox="0 0 16 16"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/></svg><svg class="close" aria-hidden="true" viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg></button>
    <div id="standby" hidden><span></span><button id="restart"></button></div>
    <div id="manual" hidden><textarea id="original" readonly></textarea><button id="dismiss"></button><button id="copy"></button></div>
    <div id="review" hidden><div id="summary" role="alert" tabindex="0"></div><textarea id="proposal" hidden maxlength="4000" rows="1"></textarea>
      <button id="decline"></button><button id="approve"></button></div>
  </main></body></html>`;

/** The panel at rest and the tallest it grows to (a review card with a proposal). */
const WIDTH = 420, REST = 46, TALLEST = 170;

interface PanelServices {
  dictation?: DictationPorts;
  draftTarget(): Promise<{ pid: number; window_id: number; bounds: Rectangle } | null> | null;
  log(message: string): void;
  /** The end did not reach agentd: stop sharing here. */
  withdraw(cause: string): void;
  restart(scope: 'desktop' | 'window', options: { fps: 30 | 60; video: boolean; current(): boolean }): Promise<void>;
}

export class CollaborationPanel {
  private win: BrowserWindow | null = null;
  private ready = false;
  private standby = false;
  private dictation?: PanelDictation;
  private readonly services: PanelServices;
  private quality = { fps: 30 as 30 | 60, video: false };
  private sharedVoice = false;
  private receiving = false;
  private rest: 'dormant' | 'waking' | 'reconnecting' | 'awake' = 'awake';
  private scope: CollaborationState['scope'] = 'window';
  private handoff: Promise<boolean> | null = null;
  /** The draft whose dictation agentd's answer may start. */
  private recording = '';
  private readonly verifyFocus?: () => Promise<boolean>;
  private readonly changed: () => void;
  private readonly avoid: () => Rectangle[];
  private readonly voiceAvailable: () => boolean;
  private serial = 0;
  private paused = false;
  /** Times sharing was paused; a text or an approval queued before a pause is never sent. */
  private pauses = 0;
  private external: { id: string; cancelled?: () => void } | null = null;
  private pending?: { code: string; request?: PanelRequest };
  /** Where the panel was last put, and the bottom edge it grows up from. A frame that differs was moved by the user. */
  private placed: Rectangle | null = null;
  private bottom = 0;
  private readonly preload: string;
  private readonly client: Pick<AgentdApi, 'json'>;
  private readonly addon: Pick<MacAddon, 'setPreventsActivation'> | null;
  constructor(preload: string, client: Pick<AgentdApi, 'json'>, addon: Pick<MacAddon, 'setPreventsActivation'> | null,
              changed: () => void, voiceAvailable: () => boolean, verifyFocus: (() => Promise<boolean>) | undefined,
              avoid: () => Rectangle[], services: PanelServices) {
    this.services = services;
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

  event(name: string, data: Record<string, unknown>) {
    this.dictation?.event(name, data);
  }

  state(s: CollaborationState) {
    if (s.on) this.quality = { fps: s.fps, video: s.video };
    if (s.phase === 'paused' && !this.paused) this.pauses++;
    this.paused = s.phase === 'paused';
    if (s.phase === 'paused') {
      this.recording = '';
      this.dictation?.cancel();
      this.notice('interrupted');
    }
    const rest = s.on && (s.phase === 'dormant' || s.phase === 'waking' || s.phase === 'reconnecting') ? s.phase : 'awake';
    if (rest !== this.rest) {
      this.rest = rest;
      if (this.ready && this.win && !this.win.isDestroyed()) this.win.webContents.send(PANEL_STATE, rest);
    }
    if (s.on && s.scope !== this.scope) {
      this.scope = s.scope;
      if (this.ready && this.win && !this.win.isDestroyed()) this.win.webContents.send(PANEL_STATE, 'scope', undefined, undefined, s.scope);
    }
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
    return (action, cancelled, options) => {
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
      win.webContents.send(PANEL_STATE, code, undefined, undefined, id, options?.tap === true);
    };
  }

  syncVoice() {
    const win = this.win;
    if (!this.ready || !win || win.isDestroyed()) return;
    const available = !this.standby && this.voiceAvailable();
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
  /** Protected panels can be absent from the system window list. Also mask their known bounds.
   *  The mask is the tallest the panel grows to: it must not move when a review card opens, or the grant being checked is lost. */
  bounds() {
    const win = this.win;
    if (!win || win.isDestroyed()) return null;
    // A bar dragged below the work area reaches past the tallest extent kept inside it.
    const grown = this.extent(win, TALLEST), now = win.getBounds();
    const x = Math.min(grown.x, now.x), y = Math.min(grown.y, now.y);
    return captureBounds(screen, { x, y, width: Math.max(grown.x + grown.width, now.x + now.width) - x,
      height: Math.max(grown.y + grown.height, now.y + now.height) - y });
  }
  frame() {
    const win = this.win;
    return win && !win.isDestroyed() ? win.getBounds() : null;
  }
  /** The panel at `height` with its bottom edge where it was left, kept inside the work area of its display. */
  private extent(win: BrowserWindow, height: number): Rectangle {
    const now = win.getBounds(), was = this.placed;
    if (!was || now.x !== was.x || now.y !== was.y || now.height !== was.height) this.bottom = now.y + now.height;
    const area = screen.getDisplayMatching(now).workArea;
    return { x: now.x, y: Math.max(area.y, Math.min(this.bottom, area.y + area.height) - height), width: now.width, height };
  }
  private fit(win: BrowserWindow, height: number) {
    if (!Number.isFinite(height)) return;
    win.setBounds(this.extent(win, Math.min(TALLEST, Math.max(REST, Math.ceil(height)))));
    this.placed = win.getBounds();
  }
  notice(code: string, request?: PanelRequest) {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (!this.ready) { this.pending = { code, request }; return; }
    win.webContents.send(PANEL_STATE, code, undefined, request);
  }

  show(id: string | null, desktop: boolean, standby = false) {
    const old = this.win;
    this.dictation?.cancel();
    this.dictation = undefined;
    if (!id && standby && old && !old.isDestroyed()) {
      this.standby = true;
      this.voice(false);
      this.handoff = null;
      this.receiving = false;
      this.notice('standby');
      return;
    }
    const position = this.standby && old && !old.isDestroyed() ? this.extent(old, REST) : null;
    this.standby = false;
    this.win = null;
    this.handoff = null;
    this.receiving = this.ready = false;
    this.rest = 'awake';
    this.scope = desktop ? 'desktop' : 'window';
    this.voice(false);
    this.pending = undefined;
    old?.destroy();
    if (!id) return;
    this.placed = null;
    // The key cap's hint is its title; the bar's other strings come with its labels.
    const hint = i18n.t('appMain:collaboration.escapeTwice').replace(/[&"<>]/g, c => `&#${c.charCodeAt(0)};`);
    const win = this.win = isolated(this.preload, PANEL_ROLE, html.replace('<kbd hidden>', `<kbd hidden title="${hint}">`), { width: WIDTH, height: REST });
    this.addon?.setPreventsActivation(win.getNativeWindowHandle());
    // Leave the document centre open, especially when a draft and a source share the display.
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const [width, height] = win.getSize();
    const at = position ?? panelLocation(area, { width, height }, this.avoid());
    win.setPosition(at.x, at.y);
    const end = () => {
      if (this.win !== win) return;
      this.dictation?.cancel();
      this.dictation = undefined;
      this.win = null;
      this.ready = false;
      this.voice(false);
      if (!win.isDestroyed()) win.destroy();
      if (this.standby) { this.standby = false; return; }
      void (async () => {
        // An end agentd did not take leaves sharing on with no bar: ask once more, then stop it here.
        for (let attempt = 0; attempt < 2; attempt++) {
          const r = await this.client.json('POST', '/live/input', { session_id: id, phase: 'end', mode: 'ask' }).catch(() => null);
          if (r?.status === 200) return;
          this.services.log('end ' + (r ? 'status=' + r.status : 'connection failed'));
        }
        this.services.withdraw('panel_end_failed');
      })();
    };
    win.setAlwaysOnTop(true, 'floating');
    win.setContentProtection(true);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    // Non-activating panels can deliver blur after submission. Set the focus barrier first.
    const releaseFocus = () => {
      if (!win.isFocused()) return;
      this.returning(win);
      releaseKeyWindow(win);
    };
    win.on('blur', () => this.returning(win));
    win.on('closed', end);
    win.webContents.once('render-process-gone', end);
    const current = () => this.win === win && !win.isDestroyed();
    if (this.services.dictation) {
      this.dictation = new PanelDictation(this.services.dictation, event => {
        if (!current() || this.standby) return;
        if (event.kind !== 'partial' && event.kind !== 'level') {
          this.services.log('dictation ' + (event.kind === 'error' ? event.reason : event.kind));
        }
        win.webContents.send(PANEL_DRAFT, event);
      });
    }
    let chain = Promise.resolve(), queued = 0, restarting = false;
    let present = -Infinity;
    this.recording = '';
    win.webContents.ipc.on(PANEL_ACTION, (_event, data: Record<string, string>) => {
      if (win !== this.win) return;
      if (data.phase === 'size') { this.fit(win, Number(data.height)); return; }
      if (data.phase === 'end' || queued >= 48) { end(); return; }
      if (this.standby) {
        if (data.phase === 'restart' && !restarting) {
          restarting = true;
          void this.services.restart(desktop ? 'desktop' : 'window', { ...this.quality, current })
            .finally(() => {
              restarting = false;
              if (current() && this.standby) this.notice('standby');
            });
        }
        return;
      }
      if (data.phase === 'presence') {
        // A key, click or focus in the panel only keeps the session awake. It takes no text and starts no turn.
        if (Date.now() - present < 5000) return;
        present = Date.now();
        void this.client.json('POST', '/live/input', { phase: 'presence', mode: 'ask', session_id: id }).catch(() => {});
        return;
      }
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
      // No microphone bytes, partial words or global chat routes cross this boundary.
      if (data.phase === 'draft_finish') {
        if (this.recording === data.draft_id) void this.dictation?.finish(this.recording);
        return;
      }
      if (!['draft_begin', 'draft_ready', 'draft_discard', 'text', 'confirm', 'decline', 'interrupt', 'dismiss'].includes(data.phase)) return;
      if (!this.dictation && (data.phase === 'draft_begin' || data.phase === 'draft_discard')) {
        // Without dictation no draft exists for agentd to begin or drop.
        if (data.phase === 'draft_begin') this.notice('asrError');
        return;
      }
      if (data.phase === 'draft_begin') {
        this.recording = data.draft_id;
        this.services.log('dictation requested');
      } else if (data.phase === 'draft_discard' || data.phase === 'draft_ready') {
        if (this.recording === data.draft_id) this.recording = '';
        this.dictation?.cancel(data.draft_id);
      }
      queued++;
      const pauses = this.pauses;
      chain = chain.then(async () => {
        if (!current() || this.standby) return;
        let unbound = false;
        if (data.phase === 'confirm' || data.phase === 'text' || data.phase === 'draft_begin') {
          releaseFocus();
          if (this.handoff && !await this.handoff) {
            this.services.log(data.phase + ' focus not restored');
            // Local dictation needs no target. A failed handoff cannot authorize a later edit.
            if (data.phase === 'draft_begin') unbound = true;
            else if (current() && !this.standby) {
              if (data.phase === 'confirm') await this.client.json('POST', '/live/input', { phase: 'decline', mode: data.mode, token: data.token, session_id: id });
              if (data.phase === 'text') win.webContents.send(PANEL_STATE, 'sendFailed', undefined, undefined, data.request_id);
              this.notice('no_live_window');
              return;
            }
          }
          if (!current() || this.standby) return;
        }
        if (data.phase === 'draft_begin' && data.draft_id !== this.recording) return;
        const target = (data.phase === 'draft_begin' || (data.phase === 'text' && data.draft_id)) &&
          !unbound && await this.services.draftTarget();
        if (!current() || this.standby || (data.phase === 'draft_begin' && data.draft_id !== this.recording)) return;
        if ((data.phase === 'text' || data.phase === 'confirm') && pauses !== this.pauses) {
          if (data.phase === 'text') win.webContents.send(PANEL_STATE, 'sendFailed', undefined, undefined, data.request_id);
          return;
        }
        const { tap, ...fields } = data;
        const r = await this.client.json('POST', '/live/input', { ...fields, session_id: id, ...(unbound && { unbound }),
          ...(target && { target }) });
        if (!current() || this.standby) return;
        if (data.phase === 'draft_discard' || (data.phase === 'interrupt' && r.status === 409 && r.body?.error === 'stale_turn')) return;
        this.services.log(data.phase + ' status=' + r.status);
        if (r.status !== 200) {
          if (data.phase === 'text') win.webContents.send(PANEL_STATE,
            r.status > 0 && r.status < 500 ? 'sendFailed' : 'uncertainDelivery', undefined, undefined, data.request_id);
          this.notice(r.status ? String(r.body?.error ?? 'failed') : 'connectionError');
        } else if (data.phase === 'draft_begin' && this.recording === data.draft_id) {
          if (this.dictation) void this.dictation.start(this.recording, tap === 'true');
          else this.notice('asrError');
        } else if (data.phase === 'text') win.webContents.send(PANEL_STATE, 'accepted', undefined, undefined, data.request_id);
      }).catch(() => {
        if (!current() || this.standby) return;
        this.services.log(data.phase + ' connection failed');
        if (data.phase === 'text') win.webContents.send(PANEL_STATE, 'uncertainDelivery', undefined, undefined, data.request_id);
        this.notice('connectionError');
      }).finally(() => { queued--; });
    });
    void win.loadURL(ORIGIN + '/isolated').then(() => {
      if (this.win !== win) return;
      const labels = i18n.t('appMain:collaboration', { returnObjects: true });
      win.webContents.send(PANEL_STATE, 'ready', { ...labels, scope: this.scope, receiving: this.receiving, voiceAvailable: this.voiceAvailable(),
        dictation: !!this.dictation });
      if (this.rest !== 'awake') win.webContents.send(PANEL_STATE, this.rest);
      this.ready = true;
      if (this.pending) this.notice(this.pending.code, this.pending.request);
      this.pending = undefined;
      win.showInactive();
    }, end);
  }
}
