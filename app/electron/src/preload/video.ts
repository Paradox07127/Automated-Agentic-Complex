// Decodes the display key frames the helper pushes, with hardware acceleration requested.
import type { VideoPicture } from '../common/capture.ts';

type Pending = { resolve(frame: VideoFrame): void; reject(reason: unknown): void };

export class VideoTrack {
  private decoder?: VideoDecoder;
  private decoded?: Pending;
  private timestamp = 0;
  private size = '';

  private dispose(reason: unknown) {
    this.decoded?.reject(reason);
    this.decoded = undefined;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = undefined;
    this.size = '';
  }

  close() { this.dispose(new Error('stream_ended')); }

  /** Each chunk is independently replaceable. */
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
      decoder.configure({ codec: 'avc1.420034', hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true });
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

  async image({ avc, width, height }: VideoPicture, output: OffscreenCanvas) {
    if (this.decoded) throw new Error('busy');
    const size = width + 'x' + height;
    if (this.size !== size) {
      this.close();
      this.size = size;
    }
    this.timestamp = Math.max(this.timestamp + 1, Math.round(performance.now() * 1000));
    const frame = await this.decode(new EncodedVideoChunk({
      type: 'key', timestamp: this.timestamp, data: Uint8Array.from(atob(avc), c => c.charCodeAt(0)),
    }));
    try {
      if (frame.displayWidth !== width || frame.displayHeight !== height) throw new Error('geometry_changed');
      output.getContext('2d', { alpha: false })!.drawImage(frame, 0, 0, width, height);
    } finally { frame.close(); }
  }
}
