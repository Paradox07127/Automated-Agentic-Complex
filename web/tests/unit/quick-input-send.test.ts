import { beforeEach, expect, it } from 'vitest';
import type { SayRequest, SayResult } from '../../src/bridge';
import { close, edit, forgetRequest, send, useSend } from '../../src/surfaces/desktop/cmd/input/sendStore';

const down: SayResult = { ok: false, reason: 'agentd' };
const quoted = { text: '翻译', surface: 'quick_input', quote: { text: '选中的一段', app: 'Notes' } } as SayRequest;

beforeEach(() => useSend.setState({ draft: '', sending: null, failure: null }));

it('sends nothing again by itself once its attachment was taken off, also while it was on its way', async () => {
  for (const when of ['during', 'after']) {
    edit('翻译');
    let answer!: (r: SayResult) => void;
    const sent = send(() => new Promise<SayResult>((resolve) => (answer = resolve)), quoted);
    if (when === 'during') forgetRequest();
    answer(down);
    await sent;
    if (when === 'after') forgetRequest();
    expect(useSend.getState().failure).toMatchObject({ res: down, request: null });
    expect(useSend.getState().draft).toBe('翻译');
  }
});

it('tells of a line of its own that failed after its panel closed, and leaves the draft as it is by then', async () => {
  for (const later of ['没写完的话', '']) {
    edit('没写完的话');
    let answer!: (r: SayResult) => void;
    const sent = send(() => new Promise<SayResult>((resolve) => (answer = resolve)), quoted, true);
    close();
    if (later === '') edit('');
    answer(down);
    await sent;
    expect(useSend.getState()).toMatchObject({ draft: later, failure: { res: down, request: null, apart: true } });
  }
});

it('keeps the reason of a newer line when an older one of a closed panel fails after it', async () => {
  let answer!: (r: SayResult) => void;
  const older = send(() => new Promise<SayResult>((resolve) => (answer = resolve)), quoted, true);
  close();
  edit('新的话');
  await send(async () => down, { text: '新的话', surface: 'quick_input' } as SayRequest);
  answer(down);
  await older;
  expect(useSend.getState().failure).toMatchObject({ request: { text: '新的话' }, apart: false });
});

it('keeps an unfinished draft beside a line of its own, whether that goes out, fails or outlives the panel', async () => {
  edit('没写完的话');
  await send(async () => ({ ok: true, line: 'a' }) as SayResult, quoted, true);
  expect(useSend.getState().draft).toBe('没写完的话');
  await send(async () => down, quoted, true);
  expect(useSend.getState()).toMatchObject({ draft: '没写完的话', failure: { request: quoted, apart: true } });
  const sent = send(async () => ({ ok: true, line: 'b' }) as SayResult, quoted, true);
  close();
  await sent;
  expect(useSend.getState().draft).toBe('没写完的话');
  await send(async () => ({ ok: true, line: 'c' }) as SayResult);
  expect(useSend.getState().draft).toBe('');
});
