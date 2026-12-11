// 动作表 preview: a hidden character is shown before her host plays, and the preview indicator ends with the motion.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useMotions } from '../../src/pages/character/useMotions';
import { createFakeBridge } from '../../src/bridge/fake';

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
