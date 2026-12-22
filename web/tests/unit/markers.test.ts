import { describe, expect, it } from 'vitest';
import { unmarked } from '../../src/domain/markers';

// Mirrors agent/agentd/tests/test_brain.py MarkerStreamTest for the text her live tail shows.

/** What the tail shows after each delta, then at the end. */
function frames(chunks: string[]): string[] {
  const shown = chunks.map((_, i) => unmarked(chunks.slice(0, i + 1).join(''), false));
  return [...shown, unmarked(chunks.join(''), true)];
}
const run = (chunks: string[]) => frames(chunks).at(-1);

describe('unmarked', () => {
  it('drops an unknown intent and keeps tags outside the grammar', () => {
    expect(run(['[intent:run_shell]嗯[mood:happy]。'])).toBe('嗯[mood:happy]。');
  });

  it('drops points, motions and emotions, known or not', () => {
    expect(run(['看这里[point:120,-40]和[point:w42]'])).toBe('看这里和');
    expect(run(['[point:1,2,3]'])).toBe('');
    expect(run(['[intent:greet][emotion:happy]你好[emotion:sul', 'ky]哼。[emotion:bored]'])).toBe('你好哼。');
    expect(run(['[motion:wave hello|3]嗨'])).toBe('嗨');
  });

  it('drops a three-part motion marker longer than 200 code points, as agentd does', () => {
    const part = 'raise the right hand slowly and wave it twice toward the viewer softly';
    const marker = `[motion:${part}|2 > ${part}|3 > ${part}|2]`;
    expect([...marker].length).toBeGreaterThan(200);
    expect(run([marker + '你好呀。'])).toBe('你好呀。');
  });

  it('shows an unclosed bracket at the end but not a cut marker', () => {
    expect(run(['结尾[intent:of'])).toBe('结尾');
    expect(run(['结尾[emotion:', 'hap'])).toBe('结尾');
    expect(run(['结尾[注'])).toBe('结尾[注');
    expect(run(['[' + '很长'.repeat(40)])).toBe('[' + '很长'.repeat(40));
  });

  it('drops the inline sounds, also when split across deltas', () => {
    expect(run(['真好笑[笑]，(laugh)要[叹气](clears throat)。[咳嗽](cough)[清嗓子](sigh)'])).toBe('真好笑，要。');
    expect(frames(['哈[', '笑]好(cle', 'ars throat)'])).toEqual(['哈', '哈好', '哈好', '哈好']);
  });

  it('keeps a sound inside inline code or a code block and drops it in plain text, however the text is split', () => {
    const cases = [
      ['可以用 `[笑]` 来表示笑声[笑]。', '可以用 `[笑]` 来表示笑声。'],
      ['代码：```\n(laugh)\n```[叹气]好。', '代码：```\n(laugh)\n```好。'],
      ['用 `[笑]` 吧[笑]', '用 `[笑]` 吧'],
    ] as const;
    for (const [text, shown] of cases) {
      for (let a = 0; a <= text.length; a++) {
        for (let b = a; b <= text.length; b++) {
          const all = frames([text.slice(0, a), text.slice(a, b), text.slice(b)]);
          expect(all.at(-1)).toBe(shown);
          for (const frame of all) expect(shown.startsWith(frame)).toBe(true);
        }
      }
    }
  });

  it('drops a tail cut off inside a marker name at the end, but not a lone bracket', () => {
    expect(unmarked('好的[int', true)).toBe('好的');
    expect(unmarked('好的[', true)).toBe('好的[');
  });
});
