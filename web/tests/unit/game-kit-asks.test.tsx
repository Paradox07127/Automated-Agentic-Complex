// ui/game: what the pages asked of the shared pieces — a clickable number block, data attributes through GameSeg, the
// wardrobe-style index cell, a DarkRow without a lead or with a NEW badge and tags, a shortcut in the yellow key, the
// formation mark and the page watermark on their own.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Pill } from '../../src/ui';
import { DarkRow, FormationMark, GameSeg, HeadStrip, IndexCell, NumBlock, PageMark, YellowKey } from '../../src/ui/game';

afterEach(cleanup);

describe('NumBlock', () => {
  it('with onClick the whole block is one button that calls it', () => {
    const onClick = vi.fn();
    render(<NumBlock label="待处理" value={6} note="最早的已经等了 2 天" onClick={onClick} />);
    const block = screen.getByRole('button', { name: /待处理/ });
    expect(block.getAttribute('data-stub')).toBe('NumBlock');
    fireEvent.click(block);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('without onClick it stays a plain block', () => {
    render(<NumBlock label="待处理" value={6} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('GameSeg', () => {
  it('passes data attributes to its root', () => {
    const { container } = render(<GameSeg label="范围" value="a" options={[{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }]} data-page-tabs="" data-scope="mine" />);
    const root = container.querySelector('[data-stub="GameSeg"]');
    expect(root?.hasAttribute('data-page-tabs')).toBe(true);
    expect(root?.getAttribute('data-scope')).toBe('mine');
  });

  it('as page tabs its options carry data-tab, the checked one data-on, as the shell reads page tabs', () => {
    render(<GameSeg label="范围" value="b" options={[{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }]} data-page-tabs="" />);
    const tabs = [...document.querySelectorAll('[data-page-tabs] [data-tab]')];
    expect(tabs.map((t) => t.textContent)).toEqual(['甲', '乙']);
    expect(tabs.map((t) => t.hasAttribute('data-on'))).toEqual([false, true]);
    cleanup();
    render(<GameSeg label="范围" value="b" options={[{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }]} />);
    expect(document.querySelector('[data-tab]')).toBeNull();
  });
});

describe('IndexCell', () => {
  it('takes a thumbnail picture, a tag and a source bar', () => {
    const { container } = render(<IndexCell thumb="/x/summer.png" label="夏装" tag={<Pill tone="info">MOD</Pill>} source="imported" />);
    const cell = screen.getByRole('button', { name: /夏装/ });
    expect(cell.querySelector('img')?.getAttribute('src')).toBe('/x/summer.png');
    expect(cell.textContent).toContain('MOD');
    expect(container.querySelector('[data-stub="IndexCell"]')?.getAttribute('data-source')).toBe('imported');
  });

  it('a thumbnail may be a node', () => {
    render(<IndexCell thumb={<span data-testid="art" />} label="冬装" />);
    expect(screen.getByRole('button', { name: /冬装/ }).contains(screen.getByTestId('art'))).toBe(true);
  });

  it('a pressed thumbnail cell carries the yellow corner tick; a resting one does not', () => {
    render(<IndexCell thumb="/x/a.png" label="夏装" pressed />);
    expect(screen.getByRole('button', { name: /夏装/ }).querySelector('[data-tick]')).not.toBeNull();
    cleanup();
    render(<IndexCell thumb="/x/a.png" label="夏装" />);
    expect(screen.getByRole('button', { name: /夏装/ }).querySelector('[data-tick]')).toBeNull();
  });
});

describe('DarkRow', () => {
  it('badge new draws a NEW mark', () => {
    const { container } = render(<DarkRow title="喜欢喝冰美式" badge="new" />);
    expect(container.querySelector('[data-badge="new"]')?.textContent).toBe('NEW');
  });

  it('noLead draws no lead cell', () => {
    const { container } = render(<DarkRow title="开心" noLead onPress={() => undefined} />);
    expect(container.querySelector('[data-stub="DarkRow"]')?.hasAttribute('data-no-lead')).toBe(true);
    expect(container.querySelector('[data-lead]')).toBeNull();
    render(<DarkRow title="难过" />);
    expect(container.ownerDocument.querySelector('[data-lead]')).not.toBeNull();
  });

  it('tags follow the sub text on the row line (.g-lrow is one line)', () => {
    render(<DarkRow title="极乐净土" sub="3:42" tags={<Pill>MOD</Pill>} />);
    const sub = screen.getByText('3:42');
    expect(sub.hasAttribute('data-sub')).toBe(true);
    expect(sub.nextElementSibling?.textContent).toBe('MOD');
  });
});

describe('YellowKey', () => {
  it('draws its shortcut in a Kbd inside the key, out of the name', () => {
    render(<YellowKey label="发送" shortcut="⌘↵" />);
    const key = screen.getByRole('button', { name: '发送' });
    expect(key.querySelector('[data-stub="Kbd"]')?.textContent).toBe('⌘↵');
  });
});

describe('FormationMark', () => {
  it('is named by the caller, and hidden from screen readers without a name', () => {
    render(<FormationMark label="在桌面上" />);
    expect(screen.getByRole('img', { name: '在桌面上' }).getAttribute('data-stub')).toBe('FormationMark');
    cleanup();
    const { container } = render(<FormationMark />);
    expect(container.querySelector('[data-stub="FormationMark"]')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('HeadStrip hangs it on the head in use', () => {
    render(<HeadStrip label="角色" current="a" heads={[{ id: 'a', name: '甲', inUse: true }, { id: 'b', name: '乙' }]} onPick={() => undefined} />);
    expect(screen.getByRole('button', { name: '甲' }).querySelector('[data-stub="FormationMark"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: '乙' }).querySelector('[data-stub="FormationMark"]')).toBeNull();
  });
});

describe('PageMark', () => {
  it('is a decoration hidden from screen readers', () => {
    const { container } = render(<PageMark />);
    expect(container.querySelector('[data-stub="PageMark"]')?.getAttribute('aria-hidden')).toBe('true');
  });
});
