// Recognition stays in the system helper. Only the isolated panel gets partials, levels and the final draft.
import { normalizeTranscript, voiceLevel, type HelperAnswer } from '../../common/push-to-talk.ts';
import type { DraftEvent } from '../../common/capture.ts';

export interface DictationPorts {
  request(op: string, data?: Record<string, unknown>, signal?: AbortSignal): Promise<HelperAnswer>;
  locale(): Promise<string>;
  device(): string;
  missing(locale: string, model: Record<string, unknown>): void;
}

interface Take {
  id: string;
  session: string;
  opening: AbortController;
  phase: 'opening' | 'listening' | 'finishing';
}

export class PanelDictation {
  private take: Take | null = null;
  private readonly ports: DictationPorts;
  private readonly publish: (e: DraftEvent) => void;

  constructor(ports: DictationPorts, publish: (e: DraftEvent) => void) {
    this.ports = ports;
    this.publish = publish;
  }

  event(name: string, data: Record<string, unknown>) {
    const t = this.take;
    if (!t || t.session !== data.session || t.phase !== 'listening') return;
    if (name === 'mic.level' && typeof data.rms === 'number' && Number.isFinite(data.rms)) {
      this.publish({ id: t.id, kind: 'level', level: voiceLevel(data.rms) });
    } else if (name === 'speech.partial' && typeof data.text === 'string') {
      this.publish({ id: t.id, kind: 'partial', text: normalizeTranscript(data.text) });
    }
  }

  async start(id: string) {
    this.cancel();
    const t: Take = { id, session: 'draft-' + crypto.randomUUID(), phase: 'opening', opening: new AbortController() };
    this.take = t;
    const p = this.ports;
    try {
      const grants = await p.request('permissions.status');
      if (this.take !== t) return;
      if (!grants.ok) return this.fail(t, 'micError');
      const { microphone, speech } = grants.result;
      if (microphone === 'notDetermined' || speech === 'notDetermined') {
        const grant = await p.request('permissions.request', { kind: 'microphone' });
        return this.fail(t, grant.ok && grant.result.state === 'granted' ? 'retryMic' : 'micError');
      }
      if (microphone !== 'granted') return this.fail(t, 'micError');
      if (speech === 'denied' || speech === 'restricted') return this.fail(t, 'speechDenied');
      const locale = await p.locale();
      if (this.take !== t) return;
      const model = await p.request('speech.model', { locale });
      if (this.take !== t) return;
      if (!model.ok || model.result.state !== 'ready') {
        if (model.ok && model.result.state === 'missing') {
          p.missing(locale, model.result);
          return this.fail(t, 'modelMissing');
        }
        return this.fail(t, 'asrError');
      }
      const device = p.device();
      const opened = await p.request('mic.start', { session: t.session, locale, transcribe: true, live_preview: true, level_events: true,
        ...(device && { device }) }, t.opening.signal);
      if (!opened.ok) {
        const code = opened.error.code;
        return this.fail(t, code === 'mic_busy' ? 'micBusy' : code === 'no_audio_device' ? 'noDevice'
          : code === 'permission_denied' ? 'micError' : code === 'model_missing' ? 'modelMissing' : 'asrError');
      }
      if (this.take !== t) return this.discard(t);
      t.phase = 'listening';
      this.publish({ id, kind: 'listening' });
    } catch { this.fail(t, 'asrError'); }
  }

  async finish(id: string) {
    const t = this.take;
    if (!t || t.id !== id || t.phase === 'finishing') return;
    if (t.phase === 'opening') { t.opening.abort(); return this.fail(t, 'short_audio'); }
    t.phase = 'finishing';
    try {
      const r = await this.ports.request('mic.stop', { session: t.session });
      if (this.take !== t) return;
      if (!r.ok || typeof r.result.text !== 'string') return this.fail(t, 'asrError');
      if (r.result.text.trim().length > 2000) return this.fail(t, 'longDraft');
      const text = normalizeTranscript(r.result.text);
      if (!text) return this.fail(t, 'transcription_failed');
      this.take = null;
      this.publish({ id, kind: 'final', text });
    } catch { this.fail(t, 'asrError'); }
  }

  cancel(id?: string) {
    const t = this.take;
    if (!t || id && id !== t.id) return;
    this.take = null;
    // A late mic.start success is paired with its own discard. A pending mic.stop already owns the device.
    if (t.phase === 'opening') t.opening.abort();
    if (t.phase === 'listening') this.discard(t);
  }

  private discard(t: Take) {
    void this.ports.request('mic.stop', { session: t.session, discard: true }).catch(() => {});
  }

  private fail(t: Take, reason: string) {
    if (t !== this.take) return;
    this.take = null;
    this.publish({ id: t.id, kind: 'error', reason });
  }
}
