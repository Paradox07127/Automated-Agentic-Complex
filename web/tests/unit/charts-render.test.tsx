import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BracketMeter, CountdownRing, HourArea, NodeChain, RunRing, SegMeter } from '../../src/charts';

afterEach(cleanup);

describe('three state channels: colour + shape + text', () => {
  it('codes interrupt and cancel as the hollow square', () => {
    const { container } = render(<RunRing state="interrupted" />);
    const ring = container.querySelector('[data-stub="RunRing"]');
    expect(ring?.getAttribute('data-shape')).toBe('hollow-square');
    expect(ring?.getAttribute('aria-label')).toBe('已中断');
  });

  it('gives run rings shape, colour family and label', () => {
    const { container } = render(<RunRing state="awaiting_approval" phase="awaiting" />);
    const ring = container.querySelector('[data-stub="RunRing"]');
    expect(ring?.getAttribute('data-tone')).toBe('waiting');
    expect(ring?.getAttribute('data-shape')).toBe('diamond');
    expect(ring?.getAttribute('aria-label')).toBe('待批准');
    expect(ring?.textContent).toBe('待');
  });

  it('pairs meter thresholds with ▲ / ■ shapes', () => {
    const level = (value: number) => {
      const { container, unmount } = render(<BracketMeter value={value} max={100} label="额度" />);
      const el = container.querySelector('[data-stub="BracketMeter"]');
      const out = [el?.getAttribute('data-level'), el?.querySelector('[data-shape]')?.getAttribute('data-shape') ?? null, el?.getAttribute('aria-label')];
      unmount();
      return out;
    };
    expect(level(0)).toEqual(['ok', null, '额度 0/100，正常']);
    expect(level(70)).toEqual(['high', 'triangle', '额度 70/100，偏高']);
    expect(level(90)).toEqual(['over', 'square', '额度 90/100，接近上限']);
    expect(level(150)).toEqual(['over', 'square', '额度 150/100，超限']);
    const tone = (value: number, t: 'usage' | 'level') => {
      const { container, unmount } = render(<BracketMeter value={value} max={1} tone={t} label="心情" />);
      const out = container.querySelector('[data-stub="BracketMeter"]')?.getAttribute('data-level');
      unmount();
      return out;
    };
    expect(tone(0.31, 'level')).toBe('level');
    expect(tone(-0.12, 'level')).toBe('negative');
    expect(tone(-1, 'usage')).toBe('negative');
    // Diverging from a baseline: below it reads negative.
    const div = render(<BracketMeter value={-0.1} max={0.6} center={0.2} marks={[0]} label="心情" readout="−0.10" />);
    expect(div.container.querySelector('[data-stub="BracketMeter"]')?.getAttribute('data-level')).toBe('negative');
    expect(div.getByText('−0.10')).toBeTruthy();
  });

  it('marks waiting and failed steps with shape and text', () => {
    const { container } = render(<SegMeter steps={[{ text: 'a', status: 'completed', since: null }, { text: 'b', status: 'waiting', since: null }, { text: 'c', status: 'pending', since: null }]} />);
    const el = container.querySelector('[data-stub="SegMeter"]');
    expect(el?.getAttribute('aria-label')).toBe('步骤 1/3，待处理：b');
    expect([...container.querySelectorAll('[data-kind]')].map((c) => c.getAttribute('data-kind'))).toEqual(['completed', 'waiting', 'pending']);
    expect(el?.textContent).toContain('◆ 待处理');
    expect(el?.textContent).toContain('1/3');
  });

  it('draws final success as a green ✓ and breaks as ✕ with unreachable downstream', () => {
    const { container } = render(<NodeChain label="交付" nodes={[{ label: '产出', state: 'done' }, { label: '断', state: 'broken' }, { label: '决定', state: 'ok' }]} recovery="重新连接" />);
    const items = [...container.querySelectorAll('li')];
    expect(items.map((li) => li.getAttribute('data-state'))).toEqual(['done', 'broken', 'unreachable']);
    expect(items[1]?.textContent).toContain('✕');
    expect(items[2]?.textContent).toContain('不可达');
    cleanup();
    const ok = render(<NodeChain label="交付" nodes={[{ label: '产出', state: 'done' }, { label: '已接受', state: 'ok' }]} />);
    expect(ok.container.querySelector('li[data-state="ok"]')?.textContent).toContain('✓');
  });
});

describe('chart readouts', () => {
  it('HourArea writes the now plate at the exact minute', () => {
    const { container } = render(<HourArea label="每小时" name="在电脑前" unit="分钟 / 小时" hours={Array.from({ length: 24 }, () => 10)} max={60} now={14 + 36 / 60} tip={(v) => String(v)} w={480} />);
    // (14 + 36/60) % 1 * 60 is 35.99…, which floored to 14:35.
    expect(container.querySelector('[data-now] text')?.textContent).toBe('14:36');
  });
});

describe('countdown ring wording', () => {
  it('does not say 即将超时 once time is up', () => {
    render(<CountdownRing secondsLeft={0} windowS={55} />);
    const timer = screen.getByRole('timer');
    expect(timer.textContent).toContain('已超时');
    expect(timer.textContent).not.toContain('即将超时');
    expect(timer.getAttribute('aria-label')).not.toContain('即将超时');
  });

  it('writes urgentText in the last 10 s', () => {
    render(<CountdownRing secondsLeft={5} windowS={8} urgentText="即将重启" />);
    const timer = screen.getByRole('timer');
    expect(timer.textContent).toContain('即将重启');
    expect(timer.getAttribute('aria-label')).toContain('即将重启');
    expect(timer.textContent).not.toContain('即将超时');
  });
});
