// The live tail reads her markers as agentd does (agent/agentd/tests/test_brain.py MarkerStreamTest).
import { expect, it } from 'vitest';
import { unmarked } from '../../src/domain/markers';

const LONG = `[motion:${Array(3).fill('raise the right hand slowly and wave it twice toward the viewer softly').join('|2 > ')}|2]`;

it.each([
  ['[intent:run_shell]嗯[mood:happy]。', '嗯[mood:happy]。'],
  ['看这里[point:120,-40]和[point:w42]', '看这里和'],
  ['[intent:greet][emotion:happy]你好[emotion:sulky]哼。', '你好哼。'],
  [`${LONG}你好呀。`, '你好呀。'],
  ['结尾[intent:of', '结尾'],
  ['好的[int', '好的'],
  ['结尾[注', '结尾[注'],
  ['真好笑[笑]，(laugh)要[叹气](clears throat)。', '真好笑，要。'],
  ['可以用 `[笑]` 来表示笑声[笑]。', '可以用 `[笑]` 来表示笑声。'],
  ['代码：```\n(laugh)\n```[叹气]好。', '代码：```\n(laugh)\n```好。'],
])('%j reads %j, and no part of a marker shows while it streams', (text, shown) => {
  expect(unmarked(text, true)).toBe(shown);
  for (let end = 0; end <= text.length; end++) expect(shown.startsWith(unmarked(text.slice(0, end), false))).toBe(true);
});
