// 动作表 preview: a hidden character is shown before her host plays, and the preview indicator ends with the motion; 动作库's order; 动作开关's rows and section chips.
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MotionSwitches, MotionTable } from '../../src/pages/character/MotionTable';
import { groupMotions, useMotions } from '../../src/pages/character/useMotions';
import { createFakeBridge } from '../../src/bridge/fake';
import { MOTIONS } from '../../src/mock/character';

afterEach(cleanup);

describe('previewing a motion', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete window.agenticComplex;
  });

  it('shows a hidden character before asking its host to play and does not claim play if showing fails', async () => {
    const bridge = createFakeBridge({surface:'main',still:true}); window.agenticComplex=bridge;
    const original=await bridge.avatar.state(); let visible=false;
    vi.spyOn(bridge.avatar,'state').mockImplementation(async()=>({...original,visible}));
    const show=vi.spyOn(bridge.avatar,'setVisible').mockImplementation(async(v)=>{ visible=v; });
    const play=vi.spyOn(bridge.avatar,'playAction').mockResolvedValue();
    const toast=vi.fn(); const {result}=renderHook(()=>useMotions({character:'si',actions:[],toast}));
    const motion=(await bridge.avatar.actions())[0]!;
    await act(()=>result.current.preview(motion,1));
    expect(show).toHaveBeenCalledWith(true); expect(play).toHaveBeenCalledWith(motion.id,1);
    visible=false; show.mockResolvedValue(); play.mockClear();
    await act(()=>result.current.preview(motion,1));
    expect(play).not.toHaveBeenCalled(); expect(toast.mock.calls.at(-1)?.[0]).toContain('角色仍处于隐藏状态');
  });

  it('ends the finite preview indicator after the motion duration', async () => {
    vi.useFakeTimers();
    const bridge = createFakeBridge({surface:'main',still:true}); window.agenticComplex=bridge;
    const motion = { ...(await bridge.avatar.actions())[0]!, durationS:.1 };
    vi.spyOn(bridge.avatar,'playAction').mockResolvedValue();
    const {result}=renderHook(()=>useMotions({character:'si',actions:[motion],toast:vi.fn()}));
    await act(()=>result.current.preview(motion,1));
    expect(result.current.play?.id).toBe(motion.id);
    await act(async()=>vi.advanceTimersByTime(200));
    expect(result.current.play).toBeNull();
  });
});

describe('动作开关', () => {
  const switches = () => render(<MotionSwitches groups={groupMotions(MOTIONS)} value={() => true} changed={{}} onToggle={() => {}} offline={false} lock={false} />);
  afterEach(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it('lets a keyboard reach a required row, whose reason then shows on the foot line', () => {
    const { container } = switches();
    const talk = container.querySelector<HTMLElement>('[data-motion-switch="talk"]')!;
    const pill = within(talk).getByText('必需').closest<HTMLElement>('[tabindex]');
    expect(pill?.tabIndex).toBe(0);
    act(() => pill!.focus());
    expect(document.activeElement).toBe(pill);
    expect(container.querySelector('[data-stub="SRowFoot"]')?.textContent).toContain('说话时必须有口型动作');
  });

  it('jumps again from the lit section chip after the list moved', () => {
    const into = vi.fn();
    Element.prototype.scrollIntoView = into;
    switches();
    const chip = within(screen.getByRole('group', { name: '跳转到分区' })).getAllByRole('button')[1]!;
    fireEvent.click(chip);
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(chip);
    expect(into).toHaveBeenCalledTimes(2);
  });
});

describe('动作库', () => {
  it('lists in the host order, not by section, and leaves out what cannot be played alone', () => {
    const at = (id: string, section: string, extra = {}) => ({ id, label: id, enabled: true, section, durationS: 1, ...extra });
    const groups = groupMotions([at('stretch', 'idle'), at('nod', 'talk'), at('walk', 'move', { playable: false }), at('click', 'react')]);
    const { container } = render(<MotionTable groups={groups} sel="" onSel={() => {}} offline={false} lock={false} />);
    expect([...container.querySelectorAll('[data-motion]')].map((r) => r.getAttribute('data-motion'))).toEqual(['stretch', 'nod', 'click']);
  });
});
