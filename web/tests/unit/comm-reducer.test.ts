import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { commReducer, ERROR_MS, failOf, FADE_MS, INITIAL, lingerMs, LOST, NO_REPLY, parseAccepted, parseAsking, parseLine, STALLED, STREAM_IDLE_MS, THINKING_MAX_MS, type CommState, type LineEvent } from '../../src/surfaces/desktop/comm/commReducer';
import { useComm } from '../../src/surfaces/desktop/comm/useComm';

const ev = (id: string, delta: string, extra: Partial<LineEvent> = {}): LineEvent => ({
  id,
  delta,
  final: false,
  cancelled: false,
  error: null,
  lane: 'character',
  reason: null,
  speak: false,
  utterance: null,
  ...extra,
});

const run = (s: CommState, ...lines: LineEvent[]) => lines.reduce((st, line) => commReducer(st, { type: 'line', line }), s);
const tick = (s: CommState, ms: number) => commReducer(s, { type: 'tick', dt: ms });

describe('comm reducer', () => {
  it('a line closed while streaming stays closed for its later deltas, and its id is forgotten at the final', () => {
    let s = run(INITIAL, ev('a', 'ab'));
    s = commReducer(s, { type: 'close', id: 'a' });
    expect(s.bars).toEqual([]);
    s = run(s, ev('a', 'cd'));
    expect(s.bars).toEqual([]);
    s = run(s, ev('a', '', { final: true }));
    expect(s.bars).toEqual([]);
    expect(s.closed).toEqual([]);
    // A line closed after its final leaves nothing behind.
    s = commReducer(run(s, ev('b', 'x', { final: true })), { type: 'close', id: 'b' });
    expect(s.closed).toEqual([]);
  });

  // A feed lost or reset while a closed line was still coming never brings its final.
  it('remembers the newest 64 lines closed before their final', () => {
    let s = INITIAL;
    for (let i = 0; i < 70; i += 1) s = commReducer(run(s, ev(`l${i}`, 'x')), { type: 'close', id: `l${i}` });
    expect(s.closed).toHaveLength(64);
    expect(s.closed.at(-1)).toBe('l69');
    expect(run(s, ev('l69', 'y')).bars).toEqual([]);
  });

  it('an error with no text still shows; a cancelled or empty line shows nothing', () => {
    expect(run(INITIAL, ev('e', '', { final: true, error: 'x' })).bars[0]?.phase).toBe('error');
    expect(run(INITIAL, ev('c', '', { final: true, cancelled: true })).bars).toEqual([]);
    expect(run(INITIAL, ev('n', '')).bars).toEqual([]);
    expect(run(INITIAL, ev('w', '  '), ev('w', '', { final: true })).bars).toEqual([]);
  });

  it('a character line while the foreground run streams is a side bar, under the main one', () => {
    let s = run(INITIAL, ev('r', '跑测试', { lane: 'agent' }), ev('s', '只读看了一眼'));
    expect(s.run).toBe('r');
    expect(s.bars.map((b) => [b.id, b.kind])).toEqual([['r', 'main'], ['s', 'side']]);
    s = run(s, ev('s2', '又问一句'));
    expect(s.bars.map((b) => [b.id, b.kind])).toEqual([['r', 'main'], ['s2', 'side']]);
    s = run(s, ev('r', '', { lane: 'agent', final: true }));
    expect(s.run).toBeNull();
    s = run(s, ev('x', '新的'));
    expect(s.bars.map((b) => [b.id, b.kind])).toEqual([['x', 'main'], ['s2', 'side']]);
  });

  it('late events of a finished line change nothing', () => {
    const s = run(INITIAL, ev('a', '完', { final: true }));
    expect(run(s, ev('a', '多余')).bars[0]?.text).toBe('完');
  });

  it('a lost feed ends every open line as an error and forgets the foreground run', () => {
    let s = run(INITIAL, ev('r', '跑测试', { lane: 'agent' }), ev('d', '完了', { lane: 'side', final: true }));
    s = commReducer(s, { type: 'lost' });
    expect(s.run).toBeNull();
    expect(s.bars.map((b) => [b.id, b.phase, b.error])).toEqual([['r', 'error', LOST], ['d', 'linger', null]]);
    expect(failOf(s.bars[0]!).reason).toBe('与后台服务的连接中断过，本轮回复可能没有显示完整。可在主窗口「对话」里看完整回复，或重新发送');
    s = run(s, ev('r', '后半句', { lane: 'agent' }));
    expect(s.bars[0]).toMatchObject({ phase: 'error', text: '跑测试' });
    const thinking = commReducer(accept(INITIAL, 't'), { type: 'lost' });
    expect(thinking.bars[0]).toMatchObject({ phase: 'error', error: LOST, left: ERROR_MS });
    const idle = run(INITIAL, ev('a', '完', { final: true }));
    expect(commReducer(idle, { type: 'lost' })).toBe(idle);
  });
});

const accept = (s: CommState, id: string, side = false) => commReducer(s, { type: 'accepted', id, side });

describe('comm reducer: 在想 from turn_accepted to the first word', () => {
  it('an empty final ends it as an error that says the model returned nothing, an error final shows the error, and a late accept of a finished line is ignored', () => {
    const empty = run(accept(INITIAL, 't'), ev('t', '', { final: true }));
    expect(empty.bars[0]).toMatchObject({ id: 't', phase: 'error', left: ERROR_MS });
    expect(failOf(empty.bars[0]!).reason).toMatch(/模型这次没有返回任何内容/);
    expect(run(accept(INITIAL, 't'), ev('t', '', { final: true, cancelled: true })).bars).toEqual([]);
    expect(run(accept(INITIAL, 't'), ev('t', '', { final: true, error: 'x' })).bars[0]?.phase).toBe('error');
    const done = run(INITIAL, ev('a', '完', { final: true }));
    expect(accept(done, 'a')).toBe(done);
  });

  it('a run that stops to ask the user a question puts it away, and its empty final shows nothing', () => {
    const asked = commReducer(accept(INITIAL, 't'), { type: 'asking', id: 't' });
    expect(asked.bars).toEqual([]);
    expect(run(asked, ev('t', '', { final: true, lane: 'agent' })).bars).toEqual([]);
    expect(parseAsking(JSON.stringify({ run_id: 't', phase: 'waiting_user', work_kind: 'foreground' }))).toBe('t');
    expect(parseAsking(JSON.stringify({ run_id: 't', phase: 'running', work_kind: 'foreground' }))).toBeNull();
  });

  it('stays until the cap, then turns into an error that goes after the error time', () => {
    let s = tick(accept(INITIAL, 't'), THINKING_MAX_MS - 1);
    expect(s.bars[0]).toMatchObject({ phase: 'thinking', text: '' });
    s = tick(s, 2);
    expect(s.bars[0]).toMatchObject({ id: 't', phase: 'error', error: NO_REPLY, left: ERROR_MS });
    expect(failOf(s.bars[0]!)).toEqual({ reason: '后台服务一直没有回复这一轮。可重新发送；反复出现时退出并重新打开 Agentic Complex', next: null });
    s = tick(s, ERROR_MS);
    expect(s.bars[0]?.phase).toBe('fading');
    s = tick(s, FADE_MS);
    expect(s.bars).toEqual([]);
  });

  it('words that come after a line ended for the cap start no bar of it, during its error or after, and its final forgets it', () => {
    let s = tick(run(INITIAL, ev('a', '前半句')), STREAM_IDLE_MS);
    expect(s.bars[0]).toMatchObject({ id: 'a', phase: 'error', error: STALLED, text: '前半句' });
    s = run(s, ev('a', '后半句'));
    expect(s.bars[0]).toMatchObject({ id: 'a', phase: 'error', text: '前半句' });
    s = run(tick(tick(s, ERROR_MS), FADE_MS), ev('a', '后半句'));
    expect(s.bars).toEqual([]);
    s = run(s, ev('a', '', { final: true }));
    expect([s.bars, s.closed]).toEqual([[], []]);
  });

  it('a line whose words stop coming for the cap turns into a stalled-reply error that goes after the error time; each word starts the cap over', () => {
    let s = tick(run(INITIAL, ev('a', '先说')), STREAM_IDLE_MS - 1);
    s = tick(run(s, ev('a', '一半')), STREAM_IDLE_MS - 1);
    expect(s.bars[0]).toMatchObject({ id: 'a', phase: 'streaming', text: '先说一半' });
    s = tick(s, 1);
    expect(s.bars[0]).toMatchObject({ id: 'a', phase: 'error', error: STALLED, left: ERROR_MS });
    expect(failOf(s.bars[0]!).reason).toBe('这句回复等了很久没有等到后续，可能没有显示完整。可在主窗口「对话」里看完整回复，或重新发送');
    s = tick(s, ERROR_MS);
    expect(s.bars[0]?.phase).toBe('fading');
    s = tick(s, FADE_MS);
    expect(s.bars).toEqual([]);
  });

  it('a late first word after the cap still fills the bar', () => {
    const s = run(tick(accept(INITIAL, 't'), THINKING_MAX_MS), ev('t', '好的'));
    expect(s.bars[0]).toMatchObject({ id: 't', phase: 'streaming', text: '好的' });
  });
});

describe('a voiced line', () => {
  it('keeps the line\'s speak and the utterance_id a later event of it brings', () => {
    let s = run(INITIAL, ev('a', '你好，', { speak: true }));
    expect(s.bars[0]).toMatchObject({ speak: true, utterance: null });
    s = run(s, ev('a', '我在。', { speak: true, utterance: 'u1' }), ev('a', '', { final: true, speak: true, utterance: 'u1' }));
    expect(s.bars[0]).toMatchObject({ phase: 'linger', speak: true, utterance: 'u1' });
  });
});

describe('parseLine', () => {
  it('reads server.py _line fields', () => {
    const data = {
      line_id: 'ab12', text_delta: '嗨', intents: [], points: [], final: true, speak: true, cancelled: false, error: null,
      generation: 3, reason: { code: 'long_dwell', activity: 'coding', dwell_min: 12 }, remembered: true,
      run_id: 'ab12', lane: 'agent', conversation_id: 'c1',
    };
    expect(parseLine(JSON.stringify(data))).toEqual({
      id: 'ab12', delta: '嗨', final: true, cancelled: false, error: null, lane: 'agent',
      reason: { code: 'long_dwell', activity: 'coding', dwell_min: 12 }, speak: true, utterance: null, conversation: 'c1',
    });
    expect(parseLine(JSON.stringify({ ...data, utterance_id: 'u1' }))?.utterance).toBe('u1');
    expect(parseLine(JSON.stringify({ line_id: 'x', text_delta: '嗨' }))?.speak).toBe(false);
    expect(parseLine(JSON.stringify({ line_id: 's', text_delta: '旁', run_id: null, lane: 'side' }))?.lane).toBe('side');
    expect(parseLine('{"text_delta":"x"}')).toBeNull();
    expect(parseLine('not json')).toBeNull();
  });

  it('reads a turn_accepted event and drops a malformed one', () => {
    const data = { line_id: 'l1', conversation_id: null, source: 'voice', trace_id: 'tr1', side: true };
    expect(parseAccepted(JSON.stringify(data))).toEqual({ id: 'l1', side: true });
    expect(parseAccepted(JSON.stringify({ ...data, line_id: '' }))).toBeNull();
    expect(parseAccepted(JSON.stringify({ ...data, side: 'no' }))).toBeNull();
    expect(parseAccepted('not json')).toBeNull();
  });
});

describe('useComm', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete window.agenticComplex;
  });

  it('a finished line runs out on time while a side answer streams a word every 100 ms', () => {
    vi.useFakeTimers();
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    const feed = new Set<(e: StreamEvent) => void>();
    vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => (feed.add(cb), () => feed.delete(cb)));
    window.agenticComplex = bridge;
    const { result } = renderHook(() => useComm(null, false));
    const send = (id: string, text: string, extra: object = {}) =>
      act(() => feed.forEach((cb) => cb({ event: 'line', id: 'x', data: JSON.stringify({ line_id: id, text_delta: text, final: false, lane: 'character', ...extra }) })));
    send('a', '说完了', { final: true });
    for (let ms = 0; ms < lingerMs('说完了') + FADE_MS + 100; ms += 100) {
      send('s', '字', { lane: 'side' });
      act(() => vi.advanceTimersByTime(100));
    }
    expect(result.current[0].bars.map((b) => b.id)).toEqual(['s']);
  });

  it('a line whose end never comes turns into an error once its words stop for the cap, not while they keep coming', () => {
    vi.useFakeTimers();
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    const feed = new Set<(e: StreamEvent) => void>();
    vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => (feed.add(cb), () => feed.delete(cb)));
    window.agenticComplex = bridge;
    const { result } = renderHook(() => useComm(null, false));
    const send = () => act(() => feed.forEach((cb) => cb({ event: 'line', id: 'x', data: JSON.stringify({ line_id: 'a', text_delta: '字', final: false, lane: 'character' }) })));
    send();
    for (let s = 1; s <= 15; s += 1) {
      act(() => vi.advanceTimersByTime(10_000));
      send();
    }
    expect(result.current[0].bars[0]).toMatchObject({ id: 'a', phase: 'streaming', text: '字'.repeat(16) });
    act(() => vi.advanceTimersByTime(STREAM_IDLE_MS - 1));
    expect(result.current[0].bars[0]?.phase).toBe('streaming');
    act(() => vi.advanceTimersByTime(1));
    expect(result.current[0].bars[0]).toMatchObject({ id: 'a', phase: 'error', error: STALLED });
  });

  it('a deleted conversation takes its lines, the lines they replaced and its waiting turn out of the bubble', () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    const feed = new Set<(e: StreamEvent) => void>();
    vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => (feed.add(cb), () => feed.delete(cb)));
    window.agenticComplex = bridge;
    const { result } = renderHook(() => useComm(null, true));
    const send = (event: string, data: object) => act(() => feed.forEach((cb) => cb({ event, id: 'x', data: JSON.stringify(data) })));
    send('line', { line_id: 'a', text_delta: '旧话题的话', final: true, lane: 'character', conversation_id: 'c1' });
    send('line', { line_id: 'b', text_delta: '在说', final: false, lane: 'character', conversation_id: 'c2' });
    send('turn_accepted', { line_id: 't', conversation_id: 'c1', source: 'text', trace_id: 'tr', side: true });
    expect(result.current[0].bars.map((b) => b.id)).toEqual(['b', 't']);
    expect(result.current[0].before.map((b) => b.id)).toEqual(['a']);
    send('conversation', { action: 'deleted', conversation_id: 'c1' });
    expect(result.current[0].bars.map((b) => b.id)).toEqual(['b']);
    expect(result.current[0].before).toEqual([]);
    send('conversation', { action: 'deleted', conversation_id: 'c2' });
    send('line', { line_id: 'b', text_delta: '接着说', final: false, lane: 'character', conversation_id: 'c2' });
    expect(result.current[0].bars).toEqual([]);
  });
});
