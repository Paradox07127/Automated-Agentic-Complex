import { ipcRenderer } from 'electron';
import { PANEL_ACTION, PANEL_STATE, type PanelRequest } from '../common/capture.ts';

export function installCollaboration() {
  let notify = (_state: string, _review?: PanelRequest, _press?: string) => {};
  ipcRenderer.on(PANEL_STATE, (_event, code: string, labels?: Record<string, string>, request?: PanelRequest, press?: string) => {
    if (!labels) return notify(code, request, press);
    const get = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
    const form = get<HTMLFormElement>('form'), input = get<HTMLTextAreaElement>('#request');
    const mic = get<HTMLButtonElement>('#mic'), send = get<HTMLButtonElement>('#send');
    const state = get('span'), end = get('#end');
    let ctx: AudioContext | null = null, stream: MediaStream | null = null, node: AudioWorkletNode | null = null;
    let recording = false, flushing = false, timeout = 0, shared = false, shortcut = '';
    let receiving = !!labels.receiving;
    const voice = get<HTMLButtonElement>('#voice');
    voice.hidden = !labels.voiceAvailable;
    const headline = () => {
      const title = get('b');
      title.textContent = labels.desktop ? labels.all : labels.window;
      title.toggleAttribute('data-wait', !receiving);
      title.title = receiving ? labels.ready : labels.waiting;
      voice.setAttribute('aria-pressed', String(shared));
      voice.textContent = shared ? labels.shortcutLive : labels.shortcutChat;
      voice.title = shared ? labels.routeChat : labels.routeLive;
    };
    headline();
    input.placeholder = labels.prompt;
    input.setAttribute('aria-label', labels.prompt);
    send.textContent = labels.send;
    end.textContent = labels.stop;
    const action = (phase: string, data = {}) => ipcRenderer.send(PANEL_ACTION, { phase, mode: 'auto', ...data });
    const interrupt = get<HTMLButtonElement>('#interrupt');
    interrupt.textContent = labels.interrupt;
    let activeToken = '';
    const setActive = (token = '') => {
      activeToken = token;
      interrupt.hidden = !token;
    };
    interrupt.onclick = () => {
      if (!activeToken) return;
      action('interrupt', { mode: 'act', token: activeToken });
      setActive();
    };
    const status = (text: string) => { state.textContent = text; };
    const standby = () => !receiving ? labels.waiting : shared ? labels.sharedReady : labels.ready;
    voice.onclick = () => {
      if (!recording) action('voice', { target: shared ? 'chat' : 'panel' });
    };
    const reset = () => {
      if (shortcut) action('voiceClosed', { press: shortcut });
      recording = flushing = false;
      shortcut = '';
      voice.disabled = false;
      window.clearTimeout(timeout);
      mic.textContent = labels.mic;
      mic.setAttribute('aria-pressed', 'false');
      input.disabled = mic.disabled = send.disabled = false;
      stream?.getTracks().forEach(t => t.stop());
      stream = null;
      if (node) node.port.onmessage = null;
      node = null;
      void ctx?.close().catch(() => {});
      ctx = null;
    };
    const abort = () => { if (recording) action('discard'); reset(); };
    const finish = () => {
      if (!recording || flushing) return;
      flushing = true;
      mic.disabled = true;
      window.clearTimeout(timeout);
      node?.port.postMessage('flush');
      timeout = window.setTimeout(abort, 1000);
    };
    const review = get('#review'), summary = get('#summary');
    const manual = get('#manual'), original = get<HTMLTextAreaElement>('#original');
    const dismiss = get<HTMLButtonElement>('#dismiss'), copy = get<HTMLButtonElement>('#copy');
    dismiss.textContent = labels.dismiss;
    copy.textContent = labels.copy;
    original.setAttribute('aria-label', labels.manual);
    const clearOriginal = () => {
      original.value = '';
      manual.hidden = true;
      form.hidden = false;
    };
    let manualToken = '';
    dismiss.onclick = () => {
      if (manualToken) action('dismiss', { token: manualToken });
      manualToken = '';
      clearOriginal();
      status(standby());
    };
    copy.onclick = async () => {
      original.focus();
      original.select();
      try {
        await navigator.clipboard.writeText(original.value);
        if (!manual.hidden) status(labels.copied);
      } catch {
        if (!manual.hidden) status(labels.selected);
      }
    };
    const approve = get<HTMLButtonElement>('#approve'), decline = get<HTMLButtonElement>('#decline');
    const proposal = get<HTMLTextAreaElement>('#proposal');
    proposal.setAttribute('aria-label', labels.correct);
    let composing = false;
    const validate = () => {
      approve.disabled = !proposal.hidden && (composing || !proposal.value || new TextEncoder().encode(proposal.value).length > 4096);
      if (!proposal.hidden) status(approve.disabled ? labels.invalidText : labels.correct);
    };
    proposal.oninput = validate;
    proposal.addEventListener('compositionstart', () => { composing = true; validate(); });
    proposal.addEventListener('compositionend', () => { composing = false; validate(); });
    approve.textContent = labels.confirm;
    decline.textContent = labels.decline;
    mic.title = labels.micHint;
    let reviewToken = '';
    const hideReview = () => {
      reviewToken = '';
      composing = false;
      summary.textContent = '';
      proposal.value = '';
      proposal.hidden = true;
      approve.disabled = false;
      review.hidden = true;
      form.hidden = false;
    };
    const decide = (phase: 'confirm' | 'decline') => {
      if (!reviewToken) return;
      if (phase === 'confirm' && approve.disabled) return;
      action(phase, { token: reviewToken, ...(phase === 'confirm' && !proposal.hidden && { text: proposal.value }) });
      hideReview();
      status(labels.acting);
    };
    approve.onclick = () => decide('confirm');
    decline.onclick = () => decide('decline');
    notify = (code, request, id) => {
      if (code === 'showShortcut' || code === 'hideShortcut') {
        voice.hidden = code === 'hideShortcut';
        if (voice.hidden) notify('toChat');
        return;
      }
      if (code === 'viewOn' || code === 'viewOff' || code === 'toPanel' || code === 'toChat') {
        if (code === 'viewOn' || code === 'viewOff') receiving = code === 'viewOn';
        else shared = code === 'toPanel';
        headline();
        if (!activeToken && !recording && !reviewToken && manual.hidden &&
            (code.startsWith('to') || [labels.waiting, labels.sharedReady, labels.ready].includes(state.textContent ?? ''))) status(standby());
        return;
      }
      if (code === 'focusPanel') {
        (reviewToken ? summary : !manual.hidden ? original : input).focus();
        return;
      }
      if (code === 'voiceBegin') {
        if (!id) return;
        if (shared && !recording && !reviewToken && manual.hidden) {
          shortcut = id;
          void start();
        } else action('voiceClosed', { press: id });
        return;
      }
      if (code === 'voiceEnd' || code === 'voiceDiscard') {
        if (shortcut && id === shortcut && recording && !flushing) {
          if (code === 'voiceEnd') release();
          else { abort(); status(standby()); }
        }
        return;
      }
      if (code === 'sent' && (activeToken || reviewToken || !manual.hidden)) return;
      setActive(code === 'acting' && !recording ? request?.token : '');
      if (!manual.hidden) clearOriginal();
      if (code === 'manual' && request?.label) {
        if (recording) return;
        hideReview();
        form.hidden = true;
        original.value = request.label;
        manualToken = request.token;
        manual.hidden = false;
      } else if (code === 'review' && request?.token) {
        if (recording) return;
        reviewToken = request.token;
        summary.textContent = request.label;
        summary.scrollTop = 0;
        proposal.hidden = request.proposal === undefined;
        proposal.value = request.proposal ?? '';
        form.hidden = true;
        review.hidden = false;
      } else if (code !== 'sent') {
        hideReview();
        if (code !== 'ready' && code !== 'acting') abort();
      }
      if (!recording) status(code === 'ready' ? standby()
        : code === 'acting' && request?.label ? request.label : labels[code] ?? labels.failed);
      if (code === 'review') validate();
    };
    reset();
    notify('ready');
    end.onclick = () => { reset(); action('end'); };
    input.onkeydown = e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        form.requestSubmit();
      }
    };
    form.onsubmit = event => {
      event.preventDefault();
      if (recording || reviewToken || !input.value.trim()) return;
      setActive();
      status(labels.sent);
      action('text', { text: input.value.trim(), request_id: crypto.randomUUID() });
      input.value = '';
    };
    document.onkeydown = e => {
      if (e.key !== 'Escape' || e.isComposing) return;
      if (!manual.hidden) dismiss.click();
      else if (reviewToken) decide('decline');
      else if (recording) { abort(); notify('ready'); }
      else action('end');
    };
    const start = async () => {
      if (reviewToken || !manual.hidden || recording) return;
      voice.disabled = true;
      // User intent revokes the previous reply before audio setup or a permission dialog can delay it.
      setActive();
      recording = true;
      action('begin');
      send.disabled = input.disabled = true;
      let opened: AudioContext | null = null;
      try {
        const ac = opened = ctx = new AudioContext({ sampleRate: 24000 });
        await ac.resume();
        await ac.audioWorklet.addModule('/pcm.js');
        if (ctx !== ac) return;
        const audio = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true }, video: false });
        if (ctx !== ac) { audio.getTracks().forEach(t => t.stop()); return; }
        stream = audio;
        node = new AudioWorkletNode(ac, 'live-pcm');
        node.port.onmessage = ({ data }: MessageEvent<Int16Array | null>) => {
          if (!recording || ctx !== ac) return;
          if (data === null) {
            status(labels.sent);
            action('commit', { request_id: crypto.randomUUID() });
            reset();
            return;
          }
          action('pcm', { pcm: btoa(String.fromCharCode(...new Uint8Array(data.buffer))) });
        };
        ac.createMediaStreamSource(audio).connect(node);
        node.connect(ac.destination);
        audio.getTracks()[0].onended = () => { if (ctx === ac) abort(); };
        mic.textContent = labels.finish;
        mic.setAttribute('aria-pressed', 'true');
        status(labels.listening);
        timeout = window.setTimeout(() => { abort(); notify('ready'); }, 60000);
      } catch {
        if (ctx === opened) { abort(); status(labels.micError); }
      }
    };
    let held: { id: number; started: number; finish: boolean } | null = null;
    const release = () => {
      if (node) finish();
      else { abort(); status(standby()); }
    };
    mic.onpointerdown = e => {
      if (e.button !== 0 || held || flushing || shortcut) return;
      e.preventDefault();
      held = { id: e.pointerId, started: performance.now(), finish: recording };
      mic.setPointerCapture(e.pointerId);
      if (!recording) void start();
    };
    mic.onpointerup = e => {
      if (!held || e.pointerId !== held.id) return;
      if (held.finish || performance.now() - held.started >= 350) release();
      held = null;
    };
    mic.onpointercancel = () => { held = null; abort(); status(standby()); };
    // Keyboard activation has no pointer sequence.
    mic.onclick = e => { if (!shortcut && e.detail === 0) recording ? release() : void start(); };
    window.addEventListener('pagehide', abort, { once: true });
  });
}
