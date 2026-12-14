import { describe, expect, it } from 'vitest';
import { saidBar } from '../../src/surfaces/desktop/bubble/useQuickInput';
import { EMPTY_TALK, rowId, TALK_KEEP, TALK_TTL_MS, talkHear, talkHide, talkSaid, type TalkLog } from '../../src/surfaces/desktop/bubble/useTalkLog';

// The talk float's log: her lines and thoughts and the user's lines by id and time, twelve at most, kept 90 s after
// nothing of hers shows.

const line = (id: string, text = id) => ({ of: 'line' as const, bar: saidBar(id, text) });
const ids = (log: TalkLog) => log.rows.map(rowId);

describe('the talk log', () => {
  it('keeps every line heard in one pass, oldest first, each with the time it came', () => {
    const log = talkHear(EMPTY_TALK, [line('a'), line('b'), line('c')], 1000);
    expect(ids(log)).toEqual(['a', 'b', 'c']);
    expect(log.rows.map((r) => r.at)).toEqual([1000, 1000, 1000]);
  });

  it('a line heard again takes its newer words in place and keeps its time; the same words change nothing', () => {
    let log = talkHear(EMPTY_TALK, [{ of: 'line', bar: { ...saidBar('a', '我看'), phase: 'streaming' } }], 1000);
    log = talkHear(log, [line('b')], 2000);
    const grown = talkHear(log, [line('a', '我看了你的终端。')], 3000);
    expect(ids(grown)).toEqual(['a', 'b']);
    expect(grown.rows[0]).toMatchObject({ at: 1000, bar: { text: '我看了你的终端。', phase: 'linger' } });
    expect(talkHear(grown, [line('a', '我看了你的终端。')], 4000)).toBe(grown);
  });

  it('keeps twelve rows, the user\'s lines among them', () => {
    let log = EMPTY_TALK;
    for (let i = 0; i < 10; i++) log = talkHear(log, [line(`h${i}`)], i);
    log = talkSaid(log, 'you:1', '好', 20);
    log = talkHear(log, [line('h10'), line('h11')], 30);
    expect(log.rows).toHaveLength(TALK_KEEP);
    expect(ids(log)[0]).toBe('h1');
    expect(ids(log)).toContain('you:1');
  });

  it('once nothing shows, a line within 90 s comes with the rows before it, a later one alone', () => {
    let log = talkHear(EMPTY_TALK, [line('a')], 0);
    log = talkHide(log, 5000);
    // Hearing what is already there again does not end the wait.
    log = talkHear(log, [line('a')], 6000);
    expect(ids(talkHear(log, [line('b')], 5000 + TALK_TTL_MS))).toEqual(['a', 'b']);
    const late = talkHear(log, [line('b')], 5001 + TALK_TTL_MS);
    expect(ids(late)).toEqual(['b']);
    expect(late.until).toBe(Infinity);
  });
});
