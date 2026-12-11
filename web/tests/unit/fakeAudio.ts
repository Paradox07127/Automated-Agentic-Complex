/** The Web Audio context jsdom lacks; each played source pushes to `started`. */
export const started: number[] = [];

export class FakeAudio {
  state = 'running';
  currentTime = 0;
  destination = {};
  createBuffer(_c: number, n: number) {
    return { getChannelData: () => new Float32Array(n), duration: 1 };
  }
  createBufferSource() {
    return { connect() {}, start: () => started.push(1), stop() {}, buffer: null };
  }
  createGain() {
    return { gain: { value: 1 }, connect() {} };
  }
  resume() {}
  close() {}
}
