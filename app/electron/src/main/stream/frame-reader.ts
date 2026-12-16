import type { HelperAnswer } from '../../common/push-to-talk.ts';

import { measureBars } from './bars.ts';
import type { DecodePixels } from './changes.ts';

interface Picture { width: number; height: number; data: string }
interface Helper { request(op: string, params?: Record<string, unknown>): Promise<HelperAnswer> }

/** No recapture. Only explicit read requests for a recently offered, already masked JPEG may use the helper. */
export class FrameReader {
  private readonly recent = new Map<number, Picture>();
  private version = 0;
  private running = false;
  private last = '';

  offer(seq: number, picture: Picture) {
    this.recent.set(seq, picture);
    if (this.recent.size > 4) this.recent.delete(this.recent.keys().next().value!);
  }

  reset() {
    this.version++;
    this.last = '';
    this.recent.clear();
  }

  bars(decode: DecodePixels | undefined, seq: number, token: string, allowed: () => boolean) {
    if (!token || this.last === token) return null;
    const source = this.recent.get(seq);
    if (!source || this.running || !allowed() || !decode) return [];
    this.last = token;
    try {
      return measureBars(decode(source), source.width, source.height);
    } catch { return []; }
  }

  async read(helper: Helper, seq: number, token: string, allowed: () => boolean): Promise<unknown[] | null> {
    if (!token || this.last === token) return null;
    const source = this.recent.get(seq), version = this.version;
    if (!source || this.running || !allowed()) return [];
    this.last = token;
    this.running = true;
    try {
      const { data, width, height } = source;
      const answer = await helper.request('ocr.recognize', { image: { format: 'jpeg', width, height, data } });
      if (version !== this.version || !allowed()) return null;
      if (!answer.ok || !Array.isArray(answer.result.lines) || answer.result.lines.length > 800) return [];
      return answer.result.lines.map(({ text, bounds }) => ({ text, bounds }));
    } catch {
      return [];
    } finally {
      this.running = false;
    }
  }
}
