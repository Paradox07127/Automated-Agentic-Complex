import { ipcRenderer } from 'electron';
import { PANEL_ACTION, PANEL_DRAFT, PANEL_STATE, RESPONDING_PHASES, type DraftEvent, type PanelRequest } from '../common/capture.ts';

/** How long the first Esc's hint stays; a second Esc while it shows stops her step, or ends the collaboration when none runs. */
const ESCAPE_AGAIN_MS = 2000;

export function installCollaboration() {
  let notify = (_state: string, _review?: PanelRequest, _press?: string, _tap?: boolean) => {};
  ipcRenderer.on(PANEL_STATE, (_event, code: string, labels?: Record<string, string>, request?: PanelRequest, press?: string,
    tap?: boolean) => {
    if (!labels) return notify(code, request, press, tap);
    const get = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
    const form = get<HTMLFormElement>('form'), input = get<HTMLTextAreaElement>('#request');
    const mic = get<HTMLButtonElement>('#mic'), send = get<HTMLButtonElement>('#send');
    const state = get('span'), end = get('#end');
    const meter = get('#meter'), clock = get('time'), wave = get('#wave');
    const cancel = get<HTMLButtonElement>('#cancel'), restart = get<HTMLButtonElement>('#restart');
    const standbyRow = get('#standby'), main = get('main');
    const bars = Array.from({ length: 12 }, () => wave.appendChild(document.createElement('i')));
    let take = '', draft = '', originalText = '', sending = '', started = 0, offline = false;
    let levels: number[] = [];
    let recording = false, flushing = false, timeout = 0, shared = false, shortcut = '';
    let receiving = !!labels.receiving, scope = labels.scope, resting = '';
    const voice = get<HTMLButtonElement>('#voice');
    voice.hidden = !labels.voiceAvailable;
    mic.hidden = !labels.dictation;
    // The dot carries the scope and the resting state; the status text is only for what needs the user now.
    const headline = () => {
      const dot = get('b');
      const text = offline ? (restart.disabled ? labels.connecting : labels.notSharing) : resting ? labels[resting]
        : scope === 'display' ? labels.onDisplay : scope === 'desktop' ? labels.onDesktop : labels.onWindow;
      dot.toggleAttribute('data-wait', offline || !receiving);
      dot.setAttribute('aria-label', text);
      dot.title = text;
      voice.setAttribute('aria-pressed', String(shared));
      voice.setAttribute('aria-label', shared ? labels.shortcutLive : labels.shortcutChat);
      voice.title = shared ? labels.routeChat : labels.routeLive;
    };
    // The icon buttons carry their names in aria-label; send and end also show them on hover.
    const name = (button: HTMLElement, text: string, hover = false) => {
      button.setAttribute('aria-label', text);
      if (hover) button.title = text;
    };
    headline();
    input.placeholder = get('#field').dataset.prompt = labels.prompt;
    input.setAttribute('aria-label', labels.prompt);
    name(send, labels.send, true);
    name(end, labels.stop, true);
    const action = (phase: string, data = {}) => ipcRenderer.send(PANEL_ACTION, { phase, mode: 'auto', ...data });
    let height = 0;
    const fit = () => {
      if (main.offsetHeight === height) return;
      height = main.offsetHeight;
      action('size', { height: String(height) });
    };
    let present = -Infinity;
    const presence = () => {
      if (performance.now() - present < 5000) return;
      present = performance.now();
      action('presence');
    };
    const interrupt = get<HTMLButtonElement>('#interrupt'), keyCap = get('kbd');
    interrupt.textContent = labels.interrupt;
    let activeToken = '';
    // `escapes`: the shell watches for Esc twice in other apps, which it does only while she acts.
    const setActive = (token = '', escapes = false) => {
      activeToken = token;
      interrupt.hidden = !token;
      keyCap.hidden = !token || !escapes;
    };
    interrupt.onclick = () => {
      if (!activeToken) return;
      action('interrupt', { mode: 'act', token: activeToken });
      setActive();
    };
    let submitted = '', finished = false;
    let retry: { id: string; text: string; draft: string } | null = null;
    let clearing = 0;
    /** The status line the Esc hint covers; while set, the next Esc stops her step or ends. */
    let escaped: { text: string; style: 'reply' | 'progress' | ''; stops: boolean } | null = null;
    const status = (text: string, style: 'reply' | 'progress' | '' = '') => {
      window.clearTimeout(clearing);
      escaped = null;
      if (text === labels.sent) clearing = window.setTimeout(() => status(''), 1500);
      state.toggleAttribute('data-reply', style === 'reply');
      state.toggleAttribute('data-progress', style === 'progress');
      state.tabIndex = style === 'reply' ? 0 : -1;
      state.textContent = text;
      state.title = text;
      state.scrollTop = 0;
      fit();
    };
    voice.onclick = () => {
      if (!recording) action('voice', { target: shared ? 'chat' : 'panel' });
    };
    const layout = () => {
      input.style.height = '';
      if (input.value && input.scrollHeight > input.clientHeight + 1) input.style.height = input.scrollHeight + input.offsetHeight - input.clientHeight + 'px';
      fit();
    };
    const controls = () => {
      name(send, sending ? labels.sending : labels.send, true);
      send.hidden = recording || (!sending && !input.value.trim());
      mic.toggleAttribute('data-opening', recording && !started);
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
    let held: { id: number; started: number; finish: boolean } | null = null;
    // A review or manual card that came while recording. The host does not send it again until its phase changes.
    let parked: { code: string; request: PanelRequest } | null = null;
    const reset = () => {
      held = null;
      if (shortcut) action('voiceClosed', { press: shortcut });
      recording = flushing = false;
      shortcut = take = '';
      window.clearTimeout(timeout);
      name(mic, labels.mic);
      mic.setAttribute('aria-pressed', 'false');
      controls();
      if (parked) {
        const { code, request } = parked;
        parked = null;
        // After the caller's own status line, so the card's prompt is what stays.
        queueMicrotask(() => notify(code, request));
      }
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
      status('');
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
      if (e.kind === 'error') { abort(); finished = true; status(labels[e.reason] ?? labels.asrError); return; }
      if (e.kind === 'listening') {
        started = performance.now();
        mic.removeAttribute('data-opening');
        status(labels.listening);
        name(mic, labels.finish);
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
      status('');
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
    notify = (code, request, id, tap) => {
      if (code === 'standby') {
        offline = true;
        sending = draft = originalText = '';
        reset();
        input.value = '';
        clearOriginal();
        hideReview();
        setActive();
        form.hidden = voice.hidden = true;
        name(end, labels.dismiss, true);
        standbyRow.hidden = false;
        get('#standby span').textContent = labels.standbyHint;
        restart.disabled = false;
        restart.textContent = labels.restart;
        headline();
        status('');
        return;
      }
      if (offline) return;
      if (code === 'scope') {
        scope = id ?? scope;
        headline();
        return;
      }
      if (code === 'dormant' || code === 'waking' || code === 'reconnecting' || code === 'awake') {
        // Only the dot changes. The draft, the form and the status text stay as the user left them.
        resting = code === 'awake' ? '' : code;
        headline();
        return;
      }
      if (code === 'sendFailed' || code === 'uncertainDelivery') {
        if (id !== sending) return;
        if (code === 'uncertainDelivery') {
          retry = { id: sending, text: input.value.trim(), draft };
        }
        sending = submitted = '';
        status(labels.failed);
        controls();
        return;
      }
      if (code === 'accepted') {
        if (id && id === sending) {
          sending = draft = originalText = input.value = '';
          if (state.textContent === labels.sending) status(labels.responding, 'progress');
          controls();
        }
        return;
      }
      if (code === 'answer') {
        setActive();
        if (recording || reviewToken || !manual.hidden || !request) return;
        if (retry && request.token === retry.id) {
          submitted = retry.id;
          retry = null;
          draft = originalText = input.value = '';
          controls();
        }
        if (request.token !== submitted) return;
        finished = true;
        status(request.label, 'reply');
        return;
      }
      if (code === 'ready' && (recording || finished || (draft && !activeToken)) && !reviewToken && manual.hidden) {
        parked = null;
        setActive();
        return;
      }
      if ([...RESPONDING_PHASES, 'responding'].includes(code)) {
        parked = null;
        if (!recording && (!draft || sending) && !reviewToken && manual.hidden && !finished) {
          setActive(request?.token);
          status(labels[code], 'progress');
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
          void start(tap);
        } else action('voiceClosed', { press: id });
        return;
      }
      if (code === 'voiceEnd' || code === 'voiceDiscard') {
        if (shortcut && id === shortcut && recording && !flushing) {
          if (code === 'voiceEnd') release();
          else { abort(); status(''); }
        }
        return;
      }
      if (code === 'sent' && (activeToken || reviewToken || !manual.hidden)) return;
      parked = null;
      finished = !['ready', 'acting', 'yielding', 'sent', 'review', 'manual'].includes(code);
      // A refused request changes nothing about what she is doing: only agentd's own notices take Stop away.
      if (id !== 'refused') setActive(code === 'acting' || code === 'yielding' ? request?.token : '', true);
      if (!manual.hidden) clearOriginal();
      if (recording && request && (code === 'manual' ? request.label : code === 'review' && request.token)) {
        parked = { code, request };
        return;
      }
      if (code === 'manual' && request?.label) {
        hideReview();
        form.hidden = true;
        original.value = request.label;
        manualToken = request.token;
        manual.hidden = false;
      } else if (code === 'review' && request?.token) {
        reviewToken = request.token;
        summary.textContent = request.label;
        summary.scrollTop = 0;
        proposal.hidden = request.proposal === undefined;
        proposal.value = request.proposal ?? '';
        form.hidden = true;
        review.hidden = false;
      } else if (code !== 'sent') {
        hideReview();
        if (code !== 'ready' && code !== 'acting' && code !== 'yielding') abort();
      }
      if (!recording) status(code === 'ready' ? (submitted ? labels.sent : '')
        : code === 'acting' && request?.label ? request.label : labels[code] ?? labels.failed);
      if (code === 'review') validate();
      controls();
    };
    reset();
    notify('ready');
    restart.onclick = () => {
      restart.disabled = true;
      headline();
      status(labels.connecting);
      action('restart');
    };
    end.onclick = () => { reset(); action('end'); };
    input.oninput = () => {
      retry = null;
      // Typing can cut the hint short; only an Esc right after a hint seen whole ends.
      if (escaped) status(escaped.text, escaped.style);
      if (draft && !input.value) {
        action('draft_discard', { draft_id: draft });
        draft = originalText = '';
        status('');
      }
      controls();
    };
    input.addEventListener('focus', presence);
    input.addEventListener('pointerdown', presence);
    input.onkeydown = e => {
      presence();
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        form.requestSubmit();
      }
    };
    form.onsubmit = event => {
      event.preventDefault();
      if (offline || sending || recording || reviewToken || !manual.hidden || !input.value.trim()) return;
      finished = false;
      status(labels.sending, 'progress');
      // A response can be lost after a successful dispatch. Retrying the same text must not repeat that input.
      submitted = sending = retry && retry.text === input.value.trim() && retry.draft === draft ? retry.id : crypto.randomUUID();
      retry = null;
      controls();
      action('text', { text: input.value.trim(), request_id: sending, ...(draft && { draft_id: draft }) });
    };
    document.onkeydown = e => {
      if (e.key !== 'Escape' || e.isComposing || e.repeat) return;
      if (!manual.hidden) dismiss.click();
      else if (reviewToken) decide('decline');
      else if (recording || draft) undo();
      else if (escaped && (activeToken || escaped.stops)) {
        status(escaped.text, escaped.style);
        if (activeToken) interrupt.click();
      } else if (escaped) action('end');
      else {
        const text = state.textContent, style = state.hasAttribute('data-reply') ? 'reply' : state.hasAttribute('data-progress') ? 'progress' : '';
        status(activeToken ? labels.escapeAgainStop : labels.escapeAgain);
        // Beside a draft the status line is cut short or hidden: a hint not seen whole never lets the next Esc end.
        if (!activeToken && state.scrollWidth > state.clientWidth) return status(text, style);
        escaped = { text, style, stops: !!activeToken };
        clearing = window.setTimeout(() => status(text, style), ESCAPE_AGAIN_MS);
      }
    };
    /** `tap`: the recording ends on the silence after speech. */
    const start = (tap = false) => {
      if (offline || draft || sending || reviewToken || !manual.hidden || recording) return;
      submitted = '';
      retry = null;
      finished = false;
      take = crypto.randomUUID();
      recording = true;
      originalText = input.value;
      started = 0;
      levels = [];
      clock.textContent = '00:00';
      bars.forEach(bar => bar.removeAttribute('style'));
      controls();
      name(mic, labels.opening);
      status(labels.preparing, 'progress');
      action('draft_begin', { draft_id: take, ...(tap && { tap: 'true' }) });
      timeout = window.setTimeout(() => { abort(); status(labels.asrError); }, 15000);
    };
    let pointerClick = false;
    mic.onpointerdown = e => {
      presence();
      if (e.button !== 0 || flushing || shortcut || mic.disabled) return;
      if (held && held.id !== e.pointerId) return;
      e.preventDefault();
      held = { id: e.pointerId, started: performance.now(), finish: recording };
      pointerClick = true;
      if (!recording) start();
      if (mic.hasPointerCapture(e.pointerId)) return;
      try { mic.setPointerCapture(e.pointerId); } catch { /* The native panel may already have released capture. */ }
    };
    document.addEventListener('pointerup', e => {
      if (!held || e.pointerId !== held.id) return;
      if (held.finish || performance.now() - held.started >= 350) release();
      held = null;
      window.setTimeout(() => { pointerClick = false; }, 0);
    });
    mic.onpointercancel = () => {
      if (!held) return;
      pointerClick = false;
      abort();
      status(labels.voiceCancelled);
    };
    mic.onclick = e => {
      presence();
      if (shortcut || flushing || (e.detail && pointerClick)) return;
      recording ? release() : start();
    };
    window.addEventListener('pagehide', abort, { once: true });
  });
}
