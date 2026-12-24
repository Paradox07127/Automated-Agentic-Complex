// The collaboration bar's take of the shared Recorder: only the isolated panel gets its partials, levels and final draft.
import { normalizeTranscript, type Recorder, type StartFailure, type StopFailure, type TakeSink } from '../../common/recorder.ts';
import type { DraftEvent } from '../../common/capture.ts';

export interface DictationPorts {
  recorder: Recorder;
  locale(): Promise<string>;
}

/** The panel's words (`appMain:collaboration`) for a take that gave no draft. */
const REASONS: Record<Exclude<StartFailure, 'cancelled'> | StopFailure, string> = {
  mic_busy: 'micBusy', no_audio_device: 'noDevice', locale_unsupported: 'languageUnsupported', asr_unavailable: 'asrError', permission_denied: 'micError',
  mic_allowed: 'retryMic', model_missing: 'modelMissing', model_downloading: 'modelDownloading', failed: 'asrError', recognition_failed: 'asrError',
  nothing_heard: 'transcription_failed',
};

/** `released`: the user is done, though the microphone still opens. */
interface Take { id: string; phase: 'opening' | 'released' | 'listening' | 'finishing'; sink: TakeSink }

export class PanelDictation {
  private take: Take | null = null;
  private readonly ports: DictationPorts;
  private readonly publish: (e: DraftEvent) => void;

  constructor(ports: DictationPorts, publish: (e: DraftEvent) => void) {
    this.ports = ports;
    this.publish = publish;
  }

  async start(id: string) {
    this.cancel();
    const lose = (reason: string) => {
      void this.ports.recorder.cancel(sink);
      this.fail(t, reason);
    };
    const sink: TakeSink = {
      level: (level) => this.publish({ id, kind: 'level', level }),
      partial: (text) => this.publish({ id, kind: 'partial', text: normalizeTranscript(text) }),
      silence: (heard) => { if (heard) void this.finish(id); else lose('transcription_failed'); },
      lost: () => lose('noDevice'),
    };
    const t: Take = this.take = { id, phase: 'opening', sink };
    const why = await this.ports.recorder.start(sink, { locale: this.ports.locale, preview: true, wanted: () => t.phase === 'opening' });
    if (this.take !== t) return;
    if (why === 'cancelled') return this.fail(t, 'short_audio');
    if (why !== null) return this.fail(t, REASONS[why]);
    if (t.phase === 'released') return this.end(t);
    t.phase = 'listening';
    this.publish({ id, kind: 'listening' });
  }

  async finish(id: string) {
    const t = this.take;
    if (!t || t.id !== id) return;
    if (t.phase === 'listening') return this.end(t);
    if (t.phase !== 'opening') return;
    // The input may be open already while the recogniser loads: what was said so far is heard once it is there.
    t.phase = 'released';
    this.ports.recorder.pause(true);
  }

  private async end(t: Take) {
    t.phase = 'finishing';
    const heard = await this.ports.recorder.stop();
    if (this.take !== t) return;
    if ('why' in heard) return this.fail(t, REASONS[heard.why]);
    this.take = null;
    this.publish({ id: t.id, kind: 'final', text: heard.text });
  }

  cancel(id?: string) {
    const t = this.take;
    if (!t || id && id !== t.id) return;
    this.take = null;
    void this.ports.recorder.cancel(t.sink);
  }

  private fail(t: Take, reason: string) {
    if (t !== this.take) return;
    this.take = null;
    this.publish({ id: t.id, kind: 'error', reason });
  }
}
