import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Region } from '../../src/bridge';
import type { ResizeOverlayState } from '../../src/bridge/resize';
import { createFakeBridge } from '../../src/bridge/fake';
import { ResizeRoot } from '../../src/surfaces/desktop/ResizeRoot';
import { panelBeside } from '../../src/surfaces/desktop/resizeLayout';

// `stack.html#/resize`: the brackets round her and one small card beside her: 大小 (slider under its marks, snapping to them on a
// drag; box), 地面高度 (slider, box, the dashed line while it is edited), 恢复默认 / 取消 / 完成; and where the card goes.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const PAGE = { width: 960, height: 640 };
const PANEL = { width: 320, height: 250 };
const inside = (r: Region) => r.x >= 0 && r.y >= 0 && r.x + r.width <= PAGE.width && r.y + r.height <= PAGE.height;

describe('panelBeside', () => {
  it('stays in the page over her when no side has room', () => {
    const her = { x: 100, y: 20, width: 700, height: 600 };
    const at = panelBeside(her, PAGE, PANEL);
    expect(inside(at)).toBe(true);
    expect(at.side).toBe('right');
  });
});

const STATE: ResizeOverlayState = { frame: { x: 300, y: 300, width: 120, height: 200 }, scale: 1, ground: 40, minGround: -200, maxPercent: 200 };

function mount() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  let push: (s: ResizeOverlayState) => void = () => {};
  vi.spyOn(bridge.resize, 'onState').mockImplementation((cb) => {
    push = cb;
    return () => {};
  });
  const calls = {
    act: vi.spyOn(bridge.resize, 'act'),
    set: vi.spyOn(bridge.resize, 'set'),
    setGround: vi.spyOn(bridge.resize, 'setGround'),
  };
  window.agenticComplex = bridge;
  render(<ResizeRoot />);
  return { calls, show: (s: ResizeOverlayState) => act(() => push(s)) };
}

const box = (name: string) => screen.getByRole('spinbutton', { name }) as HTMLInputElement;
const type = (el: HTMLInputElement, text: string) => {
  act(() => el.focus());
  fireEvent.change(el, { target: { value: text } });
};

describe('the resize overlay page', () => {
  it('the 大小 box takes a typed percentage on Enter or blur, kept in 50–200', () => {
    const { calls, show } = mount();
    show(STATE);
    type(box('大小'), '250');
    fireEvent.keyDown(box('大小'), { key: 'Enter' });
    type(box('大小'), '10');
    fireEvent.blur(box('大小'));
    type(box('大小'), '137');
    fireEvent.blur(box('大小'));
    type(box('大小'), 'abc');
    fireEvent.blur(box('大小'));
    expect(calls.set.mock.calls).toEqual([[2], [0.5], [1.37]]);
    // Enter in the box is not 完成.
    expect(calls.act).not.toHaveBeenCalled();
  });

  it('the 大小 box says when it took the limit in place of a typed value out of range, and when a typed value is no number', () => {
    const { calls, show } = mount();
    show(STATE);
    type(box('大小'), '250');
    fireEvent.keyDown(box('大小'), { key: 'Enter' });
    expect(screen.getByRole('status').textContent).toBe('大小最大为 200%，已按上限取值');
    type(box('大小'), 'abc');
    fireEvent.blur(box('大小'));
    expect(screen.getByRole('alert').textContent).toBe('大小没有更改：输入的不是数字。请输入 50–200 之间的数字');
    expect(calls.set.mock.calls).toEqual([[2]]);
  });

  it('Esc and 取消 leave without saving, back to the size before this session', () => {
    const { calls, show } = mount();
    show(STATE);
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.keyDown(window, { key: 'a' });
    expect(calls.act.mock.calls).toEqual([['cancel'], ['cancel']]);
  });

  it('confirms 恢复默认 and surfaces resize failures inline', async () => {
    const { calls, show } = mount();
    show(STATE);
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    expect((await screen.findByRole('status')).textContent).toBe('已恢复默认');
    calls.set.mockRejectedValueOnce({ code: 'failed', detail: '画面未连接' });
    fireEvent.change(screen.getByRole('slider', { name: '大小' }), { target: { value: '120' } });
    expect((await screen.findByRole('alert')).textContent).toBe('调整失败：画面未连接');
  });

  it('the wheel on the clicked 大小 slider steps by 1 %, off a mark too', () => {
    const { calls, show } = mount();
    show(STATE);
    const slider = screen.getByRole('slider', { name: '大小' });
    fireEvent.pointerDown(slider);
    act(() => slider.focus());
    fireEvent.wheel(slider, { deltaY: -100 });
    expect(calls.set.mock.calls).toEqual([[1.01]]);
  });

  it('each 大小 mark sits over the knob at its value, in a row wider than the track too', () => {
    const css = (file: string) => readFileSync(join(process.cwd(), 'src', file), 'utf8');
    const decl = (text: string, sel: string, prop: string) =>
      new RegExp(`(?:^|\\n)${sel.replace(/[.]/g, '\\.')} \\{[^}]*?\\n\\s*${prop}: ([^;]+);`).exec(text)?.[1];
    // Evaluates a calc() of px and % against the box it is set in, with the mark's or knob's place for --at / --fill-n.
    const px = (v: string, box: number, at: number) =>
      Number(new Function(`return ${v.replace(/var\(--track-w, (\d+)px\)/g, '$1').replace(/var\(--(at|fill-n)[^)]*\)/g, String(at)).replace(/(\d+(?:\.\d+)?)%/g, `($1 / 100 * ${box})`).replace(/px|calc/g, '')}`)());
    const resize = css('surfaces/desktop/ResizeRoot.module.css');
    const slider = css('ui/Slider.module.css');
    for (const row of [190, 280]) {
      const track = Math.min(px(decl(slider, '.track', 'width')!, row, 0), row);
      const width = decl(resize, '.marks', 'width');
      const marks = width ? Math.min(px(width, row, 0), row) : row;
      for (const p of [75, 100, 150]) {
        const at = (p - 50) / (200 - 50);
        const knob = px(decl(slider, '.knob', 'left')!, track, at) + px(decl(slider, '.knob', 'width')!, track, at) / 2;
        expect(px(decl(resize, '.marks i', 'left')!, marks, at), `${p} % in a ${row} px row`).toBeCloseTo(knob, 0);
      }
    }
  });
});
