// What the measure reads as each part's plate: the ⓘ ring and GameSeg's chosen block are the text's own element; the
// new game sprites; the question card's paper radio.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { InfoTip } from '../../src/ui/InfoTip';
import { GameSeg, KitGlyph, RadioPill } from '../../src/ui/game';

afterEach(cleanup);

describe('InfoTip', () => {
  it('writes the i in the ring itself, with no plate of its own inside', () => {
    render(<InfoTip>说明</InfoTip>);
    const ring = screen.getByRole('button', { name: '说明' }).firstElementChild!;
    expect(ring.children).toHaveLength(0);
    expect(ring.textContent?.trim()).toBe('i');
  });
});

describe('GameSeg', () => {
  it('draws the chosen block on the chosen option, not as an element of its own', () => {
    const { container } = render(<GameSeg label="自动记录" value="on" options={[{ value: 'on', label: '开' }, { value: 'off', label: '关' }]} />);
    expect(container.querySelector('[data-stub="GameSeg"] i')).toBeNull();
    expect(screen.getByRole('radio', { name: '开' }).getAttribute('aria-checked')).toBe('true');
  });
});

describe('KitGlyph', () => {
  it('knows the brief book, the status column and option sprites, and the title tick', () => {
    render(
      <>
        {(['adventurebook_icon', 'icon_profile_voice', 'sns_icon_chat', 'deco_assembly07'] as const).map((n) => (
          <KitGlyph key={n} name={n} />
        ))}
      </>,
    );
    const names = [...document.querySelectorAll('[data-stub="KitGlyph"]')].map((g) => [g.getAttribute('data-name'), !!g.querySelector('svg')]);
    // The tick is a decoration: without the game's sprites nothing stands in for it.
    expect(names).toEqual([
      ['adventurebook_icon', true],
      ['icon_profile_voice', true],
      ['sns_icon_chat', true],
      ['deco_assembly07', false],
    ]);
  });
});

describe('RadioPill', () => {
  it('uses the paper radio (a thin dark ring)', () => {
    render(<RadioPill label="包含" checked onSelect={() => undefined} />);
    expect(screen.getByRole('radio', { name: '包含' }).getAttribute('data-tone')).toBe('paper');
  });
});
