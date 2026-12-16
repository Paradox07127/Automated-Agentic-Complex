import { ipcRenderer } from 'electron';
import { PANEL_ACTION, PANEL_STATE } from '../common/capture.ts';

export function installCollaboration() {
  let notify = (_state: string) => {};
  ipcRenderer.on(PANEL_STATE, (_event, code: string, labels?: Record<string, string>) => {
    if (!labels) return notify(code);
    const get = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
    const form = get<HTMLFormElement>('form'), input = get<HTMLInputElement>('input'), select = get<HTMLSelectElement>('select');
    const mic = get<HTMLButtonElement>('#mic'), send = get<HTMLButtonElement>('#send');
    const state = get('span'), end = get('#end');
    let ctx: AudioContext | null = null, stream: MediaStream | null = null, node: AudioWorkletNode | null = null;
    let recording = false, flushing = false, timeout = 0;
    get('b').textContent = labels.desktop ? labels.all : labels.window;
    for (const option of select.options) option.textContent = labels[option.value];
    input.placeholder = labels.prompt;
    select.setAttribute('aria-label', labels.mode);
    input.setAttribute('aria-label', labels.prompt);
    send.textContent = labels.send;
    end.textContent = labels.stop;
    const action = (phase: string, data = {}) => ipcRenderer.send(PANEL_ACTION, { phase, mode: select.value, ...data });
    const status = (text: string) => { state.textContent = text; };
    const reset = () => {
      recording = flushing = false;
      window.clearTimeout(timeout);
      mic.textContent = labels.mic;
      mic.setAttribute('aria-pressed', 'false');
      select.disabled = input.disabled = mic.disabled = send.disabled = false;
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
    notify = code => {
      if (code !== 'sent' && code !== 'ready' && code !== 'acting') abort();
      status(labels[code] ?? labels.failed);
    };
    reset();
    notify('ready');
    end.onclick = () => { reset(); action('end'); };
    form.onsubmit = event => {
      event.preventDefault();
      if (recording || !input.value.trim()) return;
      action('text', { text: input.value.trim() });
      input.value = '';
      select.value = 'ask';
    };
    document.onkeydown = e => {
      if (e.key === 'Escape') { if (recording) { abort(); notify('ready'); } else action('end'); }
    };
    mic.onclick = async () => {
      if (recording) return finish();
      mic.disabled = send.disabled = input.disabled = select.disabled = true;
      try {
        const ac = ctx = new AudioContext({ sampleRate: 24000 });
        await ac.resume();
        await ac.audioWorklet.addModule('/pcm.js');
        const audio = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true }, video: false });
        if (ctx !== ac) { audio.getTracks().forEach(t => t.stop()); return; }
        stream = audio;
        node = new AudioWorkletNode(ac, 'live-pcm');
        node.port.onmessage = ({ data }: MessageEvent<Int16Array | null>) => {
          if (!recording) return;
          if (data === null) {
            action('commit');
            reset();
            select.value = 'ask';
            return;
          }
          action('pcm', { pcm: btoa(String.fromCharCode(...new Uint8Array(data.buffer))) });
        };
        recording = true;
        action('begin');
        ac.createMediaStreamSource(audio).connect(node);
        node.connect(ac.destination);
        audio.getTracks()[0].onended = abort;
        mic.textContent = labels.finish;
        mic.setAttribute('aria-pressed', 'true');
        mic.disabled = false;
        status(labels.listening);
        timeout = window.setTimeout(() => { abort(); notify('ready'); }, 60000);
      } catch { abort(); status(labels.micError); }
    };
    window.addEventListener('pagehide', reset, { once: true });
  });
}
