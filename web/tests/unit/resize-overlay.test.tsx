import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Region } from '../../src/bridge';
import type { ResizeOverlayState } from '../../src/bridge/resize';
import { createFakeBridge } from '../../src/bridge/fake';
import { ResizeRoot } from '../../src/surfaces/desktop/ResizeRoot';
import { panelBeside, snapPercent } from '../../src/surfaces/desktop/resizeLayout';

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
/** Her bracketed frame and the panel do not meet. */
const clear = (r: Region, f: Region) => r.x >= f.x + f.width + 8 || r.x + r.width <= f.x - 8 || r.y + r.height <= f.y - 8;

describe('snapPercent', () => {
  it('lands on a mark within 3 %, both sides and at the edge of the dead zone', () => {
    expect([snapPercent(98), snapPercent(102), snapPercent(97), snapPercent(103), snapPercent(72), snapPercent(153)]).toEqual([100, 100, 100, 100, 75, 150]);
  });

  it('leaves a size outside every dead zone as it is, and the ends of the range', () => {
    expect([snapPercent(96.9), snapPercent(103.1), snapPercent(112), snapPercent(50), snapPercent(200), snapPercent(160)]).toEqual([96.9, 103.1, 112, 50, 200, 160]);
  });

  it('takes the nearer mark and any marks and width given', () => {
    expect([snapPercent(112, [100, 125], 13), snapPercent(113, [100, 125], 13), snapPercent(5, [], 3)]).toEqual([100, 125, 5]);
  });
});

describe('panelBeside', () => {
  it('goes at her right when it fits there, 16 pt off her brackets, centred on her height', () => {
    const her = { x: 300, y: 300, width: 180, height: 288 };
    const at = panelBeside(her, PAGE, PANEL);
    expect(at).toEqual({ x: 300 + 180 + 8 + 16, y: 300 + 144 - 125, ...PANEL, side: 'right' });
    expect(inside(at) && clear(at, her)).toBe(true);
  });

  it('goes at her left when she stands against the right edge', () => {
    const her = { x: PAGE.width - 180, y: 304, width: 180, height: 288 };
    const at = panelBeside(her, PAGE, PANEL);
    expect([at.side, at.x]).toEqual(['left', PAGE.width - 180 - 8 - 16 - 320]);
    expect(inside(at) && clear(at, her)).toBe(true);
  });

  it('goes above her head when neither side has room, centred on her and kept in the page', () => {
    const her = { x: 300, y: 330, width: 380, height: 300 };
    const at = panelBeside(her, PAGE, PANEL);
    expect([at.side, at.y, at.x]).toEqual(['top', 330 - 8 - 16 - 250, 300 + 190 - 160]);
    expect(inside(at) && clear(at, her)).toBe(true);
  });

  it('stays in the page over her when no side has room', () => {
    const her = { x: 100, y: 20, width: 700, height: 600 };
    const at = panelBeside(her, PAGE, PANEL);
    expect(inside(at)).toBe(true);
    expect(at.side).toBe('right');
  });
});

const STATE: ResizeOverlayState = { frame: { x: 300, y: 300, width: 120, height: 200 }, scale: 1, ground: 40, fullscreen: true, maxPercent: 200 };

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
  it('shows nothing before the state, then her brackets and the panel without corner handles', () => {
    const { show } = mount();
    expect(screen.queryByRole('region')).toBeNull();
    show(STATE);
    expect(screen.getByRole('region', { name: '调整大小' }).hasAttribute('data-region')).toBe(true);
    expect(screen.queryByRole('slider', { name: '调整大小手柄' })).toBeNull();
    expect(box('大小').value).toBe('100');
    expect(box('地面高度').value).toBe('40');
    for (const name of ['恢复默认', '取消', '完成']) expect(screen.getByRole('button', { name })).toBeTruthy();
  });

  it('the panel stays where it opened while her frame grows and shrinks under a drag of 大小', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(260);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(139);
    const { show } = mount();
    show(STATE);
    const panel = screen.getByRole('region', { name: '调整大小' });
    const opened = { left: panel.style.left, top: panel.style.top };
    expect(opened.left).toBe(`${STATE.frame.x + STATE.frame.width + 8 + 16}px`);
    show({ ...STATE, frame: { x: 270, y: 200, width: 180, height: 300 }, scale: 1.5 });
    show({ ...STATE, frame: { x: 330, y: 400, width: 60, height: 100 }, scale: 0.5 });
    expect({ left: panel.style.left, top: panel.style.top }).toEqual(opened);
  });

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

  it('the 大小 slider: its marks over it, a drag within 3 % of one lands on it, a key steps without snapping', () => {
    const { calls, show } = mount();
    show({ ...STATE, scale: 1.25 });
    const marks = [...document.querySelectorAll('[data-marks] > i')];
    expect(marks.map((m) => m.textContent)).toEqual(['75', '100', '125', '150']);
    expect(marks.filter((m) => m.hasAttribute('data-on')).map((m) => m.textContent)).toEqual(['125']);
    const slider = screen.getByRole('slider', { name: '大小' });
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: '98' } });
    fireEvent.change(slider, { target: { value: '110' } });
    fireEvent.change(slider, { target: { value: '153' } });
    expect(calls.set.mock.calls).toEqual([[1], [1.1], [1.5]]);
    show({ ...STATE, scale: 1 });
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(calls.set.mock.calls.at(-1)).toEqual([1.01]);
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: '102' } });
    expect(calls.set.mock.calls.at(-1)).toEqual([1]);
  });

  it('地面高度: box and slider from 0 to a third of the page, the dashed line at her standing line while it is edited', () => {
    const { calls, show } = mount();
    show(STATE);
    expect(screen.getByRole('group', { name: '地面高度' }).getAttribute('aria-description')).toBe('角色站立的水平线离屏幕底边的高度');
    expect(screen.queryByText('角色站立的水平线离屏幕底边的高度')).toBeNull();
    const top = Math.floor(window.innerHeight / 3);
    const slider = screen.getByRole('slider', { name: '地面高度' });
    expect([slider.getAttribute('min'), slider.getAttribute('max')]).toEqual([String(-top), String(top)]);
    expect(document.querySelector('[data-line="ground"]')).toBeNull();
    type(box('地面高度'), '9999');
    fireEvent.keyDown(box('地面高度'), { key: 'Enter' });
    type(box('地面高度'), '-5');
    fireEvent.blur(box('地面高度'));
    type(box('地面高度'), '-9999');
    fireEvent.blur(box('地面高度'));
    expect(calls.setGround.mock.calls).toEqual([[top], [-5], [-top]]);
    act(() => slider.focus());
    expect((document.querySelector('[data-line="ground"]') as HTMLElement).style.top).toBe(`${window.innerHeight - 40}px`);
    fireEvent.change(slider, { target: { value: '120' } });
    expect(calls.setGround.mock.calls.at(-1)).toEqual([120]);
    act(() => slider.blur());
    expect(document.querySelector('[data-line="ground"]')).toBeNull();
  });

  it('the window viewport, which has no floor: no 地面高度 row or line, and 大小 ends at the largest size its screen shows', () => {
    const { calls, show } = mount();
    show({ ...STATE, fullscreen: false, maxPercent: 112 });
    expect(screen.queryByRole('group', { name: '地面高度' })).toBeNull();
    expect(screen.queryByRole('slider', { name: '地面高度' })).toBeNull();
    expect(screen.queryByRole('spinbutton', { name: '地面高度' })).toBeNull();
    expect(document.querySelector('[data-line="ground"]')).toBeNull();
    const slider = screen.getByRole('slider', { name: '大小' });
    expect([slider.getAttribute('min'), slider.getAttribute('max')]).toEqual(['50', '112']);
    expect([...document.querySelectorAll('[data-marks] > i')].map((m) => m.textContent)).toEqual(['75', '100']);
    type(box('大小'), '150');
    fireEvent.blur(box('大小'));
    expect(calls.set.mock.calls).toEqual([[1.12]]);
    for (const name of ['恢复默认', '取消', '完成']) expect(screen.getByRole('button', { name })).toBeTruthy();
  });

  it('恢复默认 and 完成 ask native for their action; Enter is 完成', () => {
    const { calls, show } = mount();
    show(STATE);
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(calls.act.mock.calls).toEqual([['restoreDefault'], ['done'], ['done']]);
  });

  it('Esc and 取消 leave without saving, back to the size before this session', () => {
    const { calls, show } = mount();
    show(STATE);
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.keyDown(window, { key: 'a' });
    expect(calls.act.mock.calls).toEqual([['cancel'], ['cancel']]);
  });
});
