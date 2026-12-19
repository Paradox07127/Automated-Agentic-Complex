// 动作编排 › 在桌面上试播 (avatar.playChain): the chain of the selection, and the reasons it greys out.
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { Toast } from '../../src/shell/feedback';
import { click, mount, node, pick, PONDER, PONDER_LOOP, toView, trigger } from './graphPage';

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;

const playBtn = () => screen.getByRole('button', { name: '在桌面上试播' }) as HTMLButtonElement;
const off = () => playBtn().getAttribute('aria-disabled') === 'true' || playBtn().disabled;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  toast = vi.fn<Toast>();
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('动作编排 › 在桌面上试播', () => {
  it('plays the chain of the selected segment once on the desktop from its start', async () => {
    const play = vi.spyOn(bridge.avatar, 'playChain');
    await mount(toast);
    expect(off()).toBe(true);
    await toView('思考');
    await pick(node(PONDER_LOOP));
    await click(playBtn());
    expect(play).toHaveBeenLastCalledWith('si', { start: PONDER });
    expect(toast).toHaveBeenLastCalledWith('正在桌面端播放「ponder_start」');
    // A trigger plays the first chain it draws.
    await pick(trigger('思考中'));
    await click(playBtn());
    expect(play).toHaveBeenLastCalledWith('si', { start: 'think_a' });
  });

  it('greys out once the renderer says it cannot, and while the avatar is not running', async () => {
    vi.spyOn(bridge.avatar, 'playChain').mockRejectedValue({ code: 'not_implemented', detail: 'avatar.playChain' });
    await mount(toast);
    await toView('思考');
    await pick(node(PONDER));
    await click(playBtn());
    expect(toast).toHaveBeenLastCalledWith('当前版本暂不支持于桌面播放', { severity: 'warning' });
    expect(off()).toBe(true);
    cleanup();
    await mount(toast, { offline: true });
    await toView('思考');
    await pick(node(PONDER));
    expect(off()).toBe(true);
  });
});
