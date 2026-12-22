// The marker grammar of agent/agentd/brain/markers.py (MarkerStream, SOUNDS); change the two together.

/** Longest bracket run treated as a possible marker; longer ones are text. */
const MAX_MARKER = 64;
/** A motion marker holds up to three motions (MOTION_PARTS), each with an English description. */
const MAX_MOTION_MARKER = 200 * 3;
const KINDS = ['intent', 'emotion', 'motion', 'point'] as const;
const MARKER = /^(intent|emotion|motion|point):[^\n]*\n?$/;
const CUT = /^\[(intent|emotion|motion|point):[^\]]*$/;
/** Length in code points, as agentd counts. */
const points = (s: string) => [...s].length;
/** Inline sounds: a voice that makes them reads each as that sound; nobody reads them. */
const SOUNDS = ['[笑]', '[叹气]', '[咳嗽]', '[清嗓子]', '(laugh)', '(sigh)', '(cough)', '(clears throat)'] as const;
const SOUND = new RegExp(SOUNDS.map((s) => s.replace(/[[\]()]/g, '\\$&')).join('|'), 'g');
const LONGEST_SOUND = Math.max(...SOUNDS.map((s) => s.length));

/** Her streamed text as the user reads it: without control markers, known or not, and inline sounds outside code; other brackets stay.
 *  Until `done` a tail that may still become a marker or a sound waits; then a cut-off control marker is dropped. */
export function unmarked(raw: string, done: boolean): string {
  let text = '';
  let data = raw;
  while (data) {
    const start = data.indexOf('[');
    if (start < 0) {
      text += data;
      break;
    }
    text += data.slice(0, start);
    data = data.slice(start);
    const end = data.indexOf(']');
    const inner = end > 0 ? data.slice(1, end) : data.slice(1);
    const limit = data.startsWith('[motion:') ? MAX_MOTION_MARKER : MAX_MARKER;
    if (inner.includes('[') || (end < 0 && points(data) > limit) || (end > limit && points(data.slice(0, end)) > limit)) {
      text += '[';
      data = data.slice(1);
      continue;
    }
    if (end < 0) {
      if (done && !CUT.test(data) && !(data.length > 1 && KINDS.some((k) => `[${k}:`.startsWith(data)))) text += data;
      break;
    }
    if (!MARKER.test(inner)) text += data.slice(0, end + 1);
    data = data.slice(end + 1);
  }
  return unsounded(text, done);
}

/** Text without its inline sounds, as brain/markers.py Unsounded; one inside `code` or a ``` block stays. Until `done`
 *  a tail that may still become a sound or a longer run of backticks waits. */
function unsounded(text: string, done: boolean): string {
  let out = '';
  let code: '' | '`' | '```' = '';
  let data = text;
  while (data) {
    const tick = data.indexOf('`');
    let part = tick < 0 ? data : data.slice(0, tick);
    data = tick < 0 ? '' : data.slice(tick);
    if (!code) {
      part = part.replace(SOUND, '');
      if (!data && !done) {
        for (let at = Math.max(0, part.length - LONGEST_SOUND); at < part.length; at++) {
          if (SOUNDS.some((s) => s.startsWith(part.slice(at)))) {
            part = part.slice(0, at);
            break;
          }
        }
      }
    }
    out += part;
    const run = data.length - data.replace(/^`+/, '').length;
    if (data && run === data.length) {
      if (done) out += data;
      break;
    }
    if (run) {
      const block = run >= 3;
      if (code === '```') code = block ? '' : '```';
      else code = block ? '```' : code ? '' : '`';
      out += data.slice(0, run);
      data = data.slice(run);
    }
  }
  return out;
}
