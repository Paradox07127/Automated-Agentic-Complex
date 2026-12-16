// The isolated capture document requests hardware acceleration. A native window supplies Annex B directly.
// For desktop sharing only the masked canvas can enter the encoder. No microphone or motion pixels here.
import type { VideoPicture } from '../common/capture.ts';

const CODEC = 'avc1.420034';
const ACCELERATION = 'prefer-hardware';
type Pending<T> = { resolve(value: T): void; reject(reason: unknown): void };

export class VideoTrack {
  private encoder?: VideoEncoder;
  private decoder?: VideoDecoder;
  private encoded?: Pending<EncodedVideoChunk>;
  private decoded?: Pending<VideoFrame>;
  private timestamp = 0;
  private size = '';

  private dispose(reason: unknown) {
    this.encoded?.reject(reason);
    this.decoded?.reject(reason);
    this.encoded = this.decoded = undefined;
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.encoder = this.decoder = undefined;
    this.size = '';
  }

  close() { this.dispose(new Error('stream_ended')); }

  private prepare(width: number, height: number) {
    const size = width + 'x' + height;
    if (this.size !== size) {
      this.close();
      this.size = size;
    }
  }

  private async encode(surface: OffscreenCanvas, fps: number): Promise<EncodedVideoChunk> {
    const { width, height } = surface;
    this.prepare(width, height);
    if (!this.encoder) {
      const encoder = this.encoder = new VideoEncoder({
        output: frame => {
          if (this.encoder !== encoder) return;
          const pending = this.encoded;
          this.encoded = undefined;
          if (frame.type === 'key') pending?.resolve(frame);
          else pending?.reject(new Error('keyframe_required'));
        },
        error: e => { if (this.encoder === encoder) this.dispose(e); },
      });
      encoder.configure({ codec: CODEC, width, height, avc: { format: 'annexb' }, latencyMode: 'realtime',
        hardwareAcceleration: ACCELERATION, bitrate: Math.min(120_000_000, width * height * 1.2 * fps), framerate: fps });
    }
    const frame = new VideoFrame(surface, { timestamp: this.timestamp });
    try {
      return await new Promise<EncodedVideoChunk>((resolve, reject) => {
        this.encoded = { resolve, reject };
        this.encoder!.encode(frame, { keyFrame: true });
      });
    } finally { frame.close(); }
  }

  /** Each chunk is independently replaceable. The live image provider samples this track. */
  private decode(chunk: EncodedVideoChunk): Promise<VideoFrame> {
    if (!this.decoder) {
      const decoder = this.decoder = new VideoDecoder({
        output: frame => {
          if (this.decoder !== decoder || !this.decoded) { frame.close(); return; }
          const pending = this.decoded;
          this.decoded = undefined;
          pending.resolve(frame);
        },
        error: e => { if (this.decoder === decoder) this.dispose(e); },
      });
      decoder.configure({ codec: CODEC, hardwareAcceleration: ACCELERATION, optimizeForLatency: true });
    }
    return new Promise((resolve, reject) => {
      this.decoded = { resolve, reject };
      const decoder = this.decoder!;
      decoder.decode(chunk);
      // An unchanged desktop can stay silent indefinitely. Do not leave its only key picture
      // in the decoder's presentation reorder buffer until a second frame arrives.
      void decoder.flush().then(() => {
        if (this.decoder === decoder && this.decoded?.resolve === resolve) this.dispose(new Error('no_picture'));
      }, e => { if (this.decoder === decoder) this.dispose(e); });
    });
  }

  async image(input: VideoPicture, output: OffscreenCanvas): Promise<void>;
  async image(input: OffscreenCanvas, output: OffscreenCanvas, fps: number): Promise<void>;
  async image(input: VideoPicture | OffscreenCanvas, output: OffscreenCanvas, fps?: number) {
    const { width, height } = input;
    if (this.encoded || this.decoded) throw new Error('busy');
    this.prepare(width, height);
    this.timestamp = Math.max(this.timestamp + 1, Math.round(performance.now() * 1000));
    const chunk = 'avc' in input ? new EncodedVideoChunk({
      type: 'key', timestamp: this.timestamp, data: Uint8Array.from(atob(input.avc), c => c.charCodeAt(0)),
    }) : await this.encode(input, fps!);
    const frame = await this.decode(chunk);
    try {
      if (frame.displayWidth !== width || frame.displayHeight !== height) throw new Error('geometry_changed');
      output.getContext('2d', { alpha: false })!.drawImage(frame, 0, 0, width, height);
    } finally { frame.close(); }
  }
}
