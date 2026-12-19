// The marker grammar of agent/agentd/brain/markers.py (MarkerStream, SOUNDS); change the two together.

/** Longest bracket run treated as a possible marker; longer ones are text. */
const MAX_MARKER = 64;
const MAX_MOTION_MARKER = 200;
const MARKER = /^(intent|emotion|motion|point):/;
const CUT = /^\[(intent|emotion|motion|point):[^\]]*$/;
/** Inline sounds: a voice that makes them reads each as that sound; nobody reads them. */
const SOUNDS = ['[笑]', '[叹气]', '[咳嗽]', '[清嗓子]', '(laugh)', '(sigh)', '(cough)', '(clears throat)'] as const;
const SOUND = new RegExp(SOUNDS.map((s) => s.replace(/[[\]()]/g, '\\$&')).join('|'), 'g');
const LONGEST_SOUND = Math.max(...SOUNDS.map((s) => s.length));

/** Her streamed text as the user reads it: without control markers, known or not, and inline sounds; other brackets stay.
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
    if (inner.includes('[') || (end < 0 && data.length > limit) || end > limit) {
      text += '[';
      data = data.slice(1);
      continue;
    }
    if (end < 0) {
      if (done && !CUT.test(data)) text += data;
      break;
    }
    if (!MARKER.test(inner)) text += data.slice(0, end + 1);
    data = data.slice(end + 1);
  }
  text = text.replace(SOUND, '');
  if (done) return text;
  for (let at = Math.max(0, text.length - LONGEST_SOUND); at < text.length; at++) {
    const tail = text.slice(at);
    if (SOUNDS.some((s) => s.startsWith(tail))) return text.slice(0, at);
  }
  return text;
}
