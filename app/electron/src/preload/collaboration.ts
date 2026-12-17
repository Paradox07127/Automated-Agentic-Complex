import { ipcRenderer } from 'electron';
import { PANEL_ACTION, PANEL_DRAFT, PANEL_STATE, type DraftEvent, type PanelRequest } from '../common/capture.ts';

export function installCollaboration() {
  let notify = (_state: string, _review?: PanelRequest, _press?: string) => {};
  ipcRenderer.on(PANEL_STATE, (_event, code: string, labels?: Record<string, string>, request?: PanelRequest, press?: string) => {
    if (!labels) return notify(code, request, press);
    const get = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
    const form = get<HTMLFormElement>('form'), input = get<HTMLTextAreaElement>('#request');
    const mic = get<HTMLButtonElement>('#mic'), send = get<HTMLButtonElement>('#send');
    const state = get('span'), end = get('#end');
    const meter = get('#meter'), clock = get('time'), wave = get('#wave');
    const cancel = get<HTMLButtonElement>('#cancel'), restart = get<HTMLButtonElement>('#restart');
    const standbyRow = get('#standby');
    const bars = Array.from({ length: 24 }, () => wave.appendChild(document.createElement('i')));
    let take = '', draft = '', originalText = '', sending = '', started = 0, offline = false;
    let levels: number[] = [];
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
    const layout = () => {
      input.removeAttribute('data-wrap');
      if (input.scrollHeight > input.clientHeight + 1) input.toggleAttribute('data-wrap', true);
    };
    const controls = () => {
      mic.disabled = !!draft || !!sending || flushing;
      input.readOnly = recording || !!sending;
      send.disabled = recording || !!sending || !input.value.trim();
      cancel.hidden = (!recording && !draft) || !!sending || form.hidden;
      cancel.textContent = recording ? labels.cancelVoice : labels.undoVoice;
      voice.disabled = recording;
      document.body.toggleAttribute('data-recording', recording);
      meter.hidden = !recording;
      layout();
    };
    const reset = () => {
      if (shortcut) action('voiceClosed', { press: shortcut });
      recording = flushing = false;
      shortcut = take = '';
      window.clearTimeout(timeout);
      mic.textContent = labels.mic;
      mic.setAttribute('aria-pressed', 'false');
      controls();
    };
    const abort = () => {
      if (take) {
        action('draft_discard', { draft_id: take });
        input.value = originalText;
      }
      reset();
    };
    const undo = () => {
      if (sending) return;
      if (draft) {
        action('draft_discard', { draft_id: draft });
        draft = '';
        input.value = originalText;
      }
      abort();
      status(standby());
    };
    cancel.onclick = undo;
    const release = () => {
      if (!recording || flushing) return;
      if (!started) { abort(); status(labels.short_audio); return; }
      flushing = true;
      controls();
      status(labels.processing);
      action('draft_finish', { draft_id: take });
      window.clearTimeout(timeout);
      timeout = window.setTimeout(() => { abort(); status(labels.asrError); }, 15000);
    };
    ipcRenderer.on(PANEL_DRAFT, (_event, e: DraftEvent) => {
      if (!recording || !take || e.id !== take || offline) return;
      if (e.kind === 'error') { abort(); status(labels[e.reason] ?? labels.asrError); return; }
      if (e.kind === 'listening') {
        started = performance.now();
        status(labels.listening);
        mic.textContent = labels.finish;
        mic.setAttribute('aria-pressed', 'true');
        window.clearTimeout(timeout);
        timeout = window.setTimeout(release, 60000);
      } else if (e.kind === 'level') {
        levels.push(e.level);
        if (levels.length > bars.length) levels.shift();
        bars.forEach((bar, i) => {
          const v = levels[i - bars.length + levels.length] ?? 0;
          bar.style.height = Math.round(2 + v * 20) + 'px';
          bar.style.opacity = String(.35 + .65 * v);
        });
        const seconds = Math.floor((performance.now() - started) / 1000);
        clock.textContent = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
      } else {
        const text = originalText + e.text;
        if (text.length > input.maxLength) { abort(); status(labels.longDraft); return; }
        input.value = text;
        layout();
        input.scrollTop = input.scrollHeight;
        if (e.kind === 'partial') {
          if (!flushing) status(labels.partial);
        } else {
          draft = take;
          action('draft_ready', { draft_id: draft });
          reset();
          status(labels.editDraft);
        }
      }
    });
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
      if (code === 'standby') {
        offline = true;
        sending = draft = originalText = '';
        reset();
        input.value = '';
        clearOriginal();
        hideReview();
        setActive();
        form.hidden = voice.hidden = true;
        end.textContent = labels.dismiss;
        get('b').toggleAttribute('data-wait', true);
        get('b').title = labels.notSharing;
        standbyRow.hidden = false;
        get('#standby span').textContent = labels.standbyHint;
        restart.disabled = false;
        restart.textContent = labels.restart;
        status(labels.notSharing);
        return;
      }
      if (offline) return;
      if (code === 'sendFailed' && id === sending) {
        sending = '';
        controls();
        return;
      }
      if (code === 'accepted') {
        if (id && id === sending) {
          sending = draft = originalText = input.value = '';
          if (state.textContent === labels.sending) status(labels.sent);
          controls();
        }
        return;
      }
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
        if (shared && !recording && !sending && !draft && !reviewToken && manual.hidden) {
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
      controls();
    };
    reset();
    notify('ready');
    restart.onclick = () => {
      restart.disabled = true;
      status(labels.connecting);
      action('restart');
    };
    end.onclick = () => { reset(); action('end'); };
    input.oninput = () => {
      if (draft && !input.value) {
        action('draft_discard', { draft_id: draft });
        draft = originalText = '';
        status(standby());
      }
      controls();
    };
    input.onkeydown = e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        form.requestSubmit();
      }
    };
    form.onsubmit = event => {
      event.preventDefault();
      if (offline || sending || recording || reviewToken || !manual.hidden || !input.value.trim()) return;
      setActive();
      status(labels.sending);
      sending = crypto.randomUUID();
      controls();
      action('text', { text: input.value.trim(), request_id: sending, ...(draft && { draft_id: draft }) });
    };
    document.onkeydown = e => {
      if (e.key !== 'Escape' || e.isComposing) return;
      if (!manual.hidden) dismiss.click();
      else if (reviewToken) decide('decline');
      else if (recording || draft) undo();
      else action('end');
    };
    const start = () => {
      if (offline || draft || sending || reviewToken || !manual.hidden || recording) return;
      setActive();
      take = crypto.randomUUID();
      recording = true;
      originalText = input.value;
      started = 0;
      levels = [];
      clock.textContent = '00:00';
      bars.forEach(bar => bar.removeAttribute('style'));
      controls();
      status(labels.preparing);
      action('draft_begin', { draft_id: take });
      timeout = window.setTimeout(() => { abort(); status(labels.asrError); }, 15000);
    };
    let held: { id: number; started: number; finish: boolean } | null = null;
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
