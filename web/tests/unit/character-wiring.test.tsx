// Character wiring: agentd method, path and body per call, and what the page shows of agentd's shapes.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { AgentdCallError } from '../../src/bridge/agentd';
import { CHARACTER_LOOKS, WIRE_CHARACTER_STATE } from '../../src/mock/fixtures';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { failure, resetState } from '../../src/pages/character/api';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { pageProps } from './operatorPage';
import { Stage, type StageProps } from '../../src/pages/character/Stage';
import { SWITCH_STAGE_LABELS } from '../../src/pages/character/switchStages';
import { useSwitch } from '../../src/pages/character/useSwitch';
import { fromCharacterState, type CharacterState } from '../../src/domain';
import { pluginsOn, pluginsReset } from './plugins';
import { WithQuery } from './withQuery';

// Every plug-in on, so the page reads and shows what its plug-ins add.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

const noop = () => {};
let bridge: AgenticComplexBridge;

function install(over: Parameters<typeof createFakeBridge>[0] = { surface: 'main' }) {
  bridge = createFakeBridge({ still: true, ...over });
  window.agenticComplex = bridge;
  return vi.spyOn(bridge.agentd, 'request');
}

beforeEach(() => {
  install();
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
});

describe('character state reset', () => {
  it('sends DELETE /character/state {character_id} and returns the state agentd answers', async () => {
    const spy = install();
    const answer = { ...WIRE_CHARACTER_STATE, labels: { energy: 'tired', mood: 'low', engagement: 'idle' } };
    spy.mockResolvedValueOnce({ status: 200, body: answer });
    const fresh = await resetState(STATE_WITH_CAUSES);
    expect(spy).toHaveBeenCalledWith('DELETE', '/character/state', { character_id: 'si' }, undefined);
    expect(fresh).toEqual(fromCharacterState(answer));
  });

  it('says 已在其他位置更新 when the character changed meanwhile', async () => {
    const other: CharacterState = { ...STATE_WITH_CAUSES, character_id: 'voice_a' };
    const e = await resetState(other).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AgentdCallError);
    expect((e as AgentdCallError).code).toBe('character_changed');
    expect(failure(e)).toEqual({ kind: 'conflict', text: '已在其他位置更新' });
  });
});

const characters = [
  { id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: CHARACTER_LOOKS.si ?? [] },
  { id: 'voice_a', name: '示例甲', en: 'VOICE_A', active: false, voice: true, appearances: CHARACTER_LOOKS.voice_a ?? [] },
];

function Op(over: Partial<OperatorProps> = {}) {
  return (
    <Operator
      {...pageProps}
      roster={characters}
      current="si"
      sw={{ state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop }}
      offline={false}
      backoff={null}
      onRestart={noop}
      actions={MOTIONS}
      motionsError={null}
      onRetryMotions={noop}
      charState={STATE_WITH_CAUSES}
      toast={noop}
      {...over}
    />
  );
}

/** A motion row's 开 / 关 switch, named by the motion. */
const toggle = (name: string) => screen.getByRole('switch', { name });
/** The 开关 tab of 动作. */
const openSwitches = () => fireEvent.click(within(screen.getByRole('tablist', { name: '角色页签' })).getByRole('tab', { name: /开关/ }));
const isOn = (g: HTMLElement) => g.getAttribute('aria-checked') === 'true';
const flip = (g: HTMLElement) => fireEvent.click(g);

describe('motions (avatar.actions shape)', () => {
  it('saves through setActionSwitches and keeps the table the host sends back', async () => {
    const toast = vi.fn();
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: { nod: true }, adjusted: [{ id: 'nod', reason: 'last_in_section' }] });
    render(<Op toast={toast} />, { wrapper: WithQuery });
    openSwitches();
    flip(toggle('点头附和'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith('si', { nod: false }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(String(toast.mock.calls[0]?.[0])).toContain('分区内至少保留一项');
    expect(isOn(toggle('点头附和'))).toBe(true);
  });

  it('says an unconfirmed play in Chinese, and a save refused with a code it does not know without showing that code', async () => {
    const toast = vi.fn();
    vi.spyOn(bridge.avatar, 'playAction').mockRejectedValue({ code: 'queue_full' });
    vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: {}, adjusted: [], error: 'table_locked' });
    render(<Op toast={toast} />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('button', { name: /桌面预览/ }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    openSwitches();
    flip(within(screen.getByRole('region', { name: '动作开关' })).getAllByRole('switch').find((g) => g.getAttribute('aria-disabled') !== 'true')!);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    const said = toast.mock.calls.map((c) => String(c[0]));
    expect(said[0]).toContain('角色没有响应，请确认角色已显示后再试');
    expect(said[1]).toContain('角色渲染程序未能完成该操作');
    expect(said[1]).not.toContain('table_locked');
    expect(said[0]).not.toContain('queue_full');
  });

  it('says nothing when the user stopped a play still waiting for her', async () => {
    const toast = vi.fn();
    const play = vi.spyOn(bridge.avatar, 'playAction').mockRejectedValue({ code: 'stopped' });
    render(<Op toast={toast} />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('button', { name: /桌面预览/ }));
    await waitFor(() => expect(play).toHaveBeenCalled());
    await act(() => new Promise((done) => setTimeout(done, 0)));
    expect(toast).not.toHaveBeenCalled();
  });
});

const stageProps: StageProps = {
  mode: 'detail',
  name: '示例乙',
  activity: '坐着',
  offline: false,
  backoff: null,
  onRestart: noop,
  sw: { phase: 'idle' },
  currentName: '示例乙',
  onRetry: noop,
  onDismiss: noop,
};

const CEDAR = { id: 'cedar', name: '示例丙', en: 'CEDAR', active: false };

describe('switching', () => {
  function Harness() {
    // Every switch asks first; the harness confirms at once.
    const sw = useSwitch({ initial: { phase: 'idle' }, runningTasks: async () => [], ask: (spec) => spec.onConfirm(), onDone: noop });
    return (
      <>
        <button type="button" onClick={() => sw.request(CEDAR, 'si', '示例乙')}>
          go
        </button>
        <Stage {...stageProps} sw={sw.state} onRetry={sw.retry} onDismiss={sw.dismiss} />
      </>
    );
  }

  it('asks first and says what happens to the current character', async () => {
    const ask = vi.fn();
    function Asking() {
      const sw = useSwitch({ initial: { phase: 'idle' }, runningTasks: async () => [], ask, onDone: noop });
      return (
        <button type="button" onClick={() => sw.request(CEDAR, 'si', '示例乙')}>
          go
        </button>
      );
    }
    const to = vi.spyOn(bridge.character, 'switchTo');
    render(<Asking />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[0].note).toContain('示例乙 将先退出桌面显示');
    expect(to).not.toHaveBeenCalled();
  });

  it('calls character.switchTo after the confirm and stops at the stage the shell names', async () => {
    const to = vi.spyOn(bridge.character, 'switchTo').mockResolvedValue({ ok: false, stage: 'avatar', reason: 'pack_clip_missing' });
    render(<Harness />, { wrapper: WithQuery });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })));
    expect(to).toHaveBeenCalledWith('cedar');
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('li[data-state="broken"]')?.textContent).toContain(SWITCH_STAGE_LABELS.avatar);
    expect(alert.textContent).toContain('角色包缺少它要用的动作文件');
  });
});
