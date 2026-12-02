// Her whole line shows: the bubble grows to half the screen's visible height before it scrolls, and the subtitle bar keeps
// every line of it. jsdom applies no stylesheet, so the rules are read as text.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Speech } from '../../src/surfaces/desktop/bubble/Speech';
import type { Bar } from '../../src/surfaces/desktop/comm/commReducer';
import { Subtitle } from '../../src/surfaces/desktop/comm/Subtitle';

afterEach(cleanup);

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/surfaces/desktop');
/** The last rule for `selector` alone, which wins over a shared one before it. */
const rule = (file: string, selector: string) => {
  const css = readFileSync(resolve(desktop, file), 'utf8');
  return [...css.matchAll(new RegExp(`\\n${selector.replace('.', '\\.')} \\{([^}]*)\\}`, 'g'))].at(-1)?.[1] ?? '';
};
const LONG = '回来啦？Claude 的会话还在思考，你走前像是在处理别的事，接着忙吧。'.repeat(4).slice(0, 120);
const bar: Bar = { id: 'l1', kind: 'main', text: LONG, phase: 'linger', reason: null, error: null, pinned: false, held: false, left: 0, total: 0, seq: 1 };

describe('her whole line', () => {
  it('in the bubble has no three-line cap, only half the screen', () => {
    render(<Speech bar={bar} name="" onOpen={() => {}} />);
    expect(screen.getByRole('status').textContent).toContain(LONG);
    const say = rule('bubble/Bubble.module.css', '.say');
    expect(say).not.toMatch(/max-height:\s*\d/);
    expect(say).toMatch(/max-height:\s*var\(--bubble-say-h/);
  });

  it('in the subtitle bar keeps every line, none clipped', () => {
    render(<Subtitle bar={bar} name="祀" onOpen={() => {}} go={() => {}} />);
    expect(document.querySelector('[data-subtitle]')!.textContent).toContain(LONG);
    const text = rule('comm/Subtitle.module.css', '.text');
    expect(text).not.toMatch(/max-height/);
    expect(text).not.toMatch(/overflow:\s*hidden/);
  });
});
