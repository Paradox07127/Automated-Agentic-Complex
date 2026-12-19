// Character wiring: agentd method, path and body per call, and what the page shows of agentd's shapes.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import errors from '../../../protocol/errors/errors.json';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { AgentdCallError } from '../../src/bridge/agentd';
import { CHARACTER_LOOKS, NOW, STATE_LOG } from '../../src/mock/fixtures';
import { MOTIONS, STATE_WITH_CAUSES, WIRE_STATE_WITH_CAUSES } from '../../src/mock/character';
import { failure, readHistory, readRunningTasks, readState, resetState } from '../../src/pages/character/api';
import { MotionSwitches, MotionTable } from '../../src/pages/character/MotionTable';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { Stage, type StageProps } from '../../src/pages/character/Stage';
import { groupMotions, useMotions } from '../../src/pages/character/useMotions';
import { useSwitch } from '../../src/pages/character/useSwitch';
import type { CharacterState } from '../../src/domain';
import { pluginsOn, pluginsReset } from './plugins';
import { WithQuery } from './withQuery';

// Every plug-in on, so the page reads and shows what its plug-ins add.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

const noop = () => {};
const NOW_S = Math.floor(NOW / 1000);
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

describe('character state reads', () => {
  it('reads GET /character/state and turns ISO cause times into ms and keeps the raw activity key', async () => {
    const spy = install();
    const s = await readState();
    expect(spy).toHaveBeenCalledWith('GET', '/character/state', undefined);
    expect(s?.character_id).toBe('si');
    expect(s?.activity).toBe('sit');
    expect(s?.affects_behavior).toBe(true);
    expect(s?.baseline).toBeUndefined();
    const first = WIRE_STATE_WITH_CAUSES.causes[0]!;
    expect(s?.causes[0]?.at).toBe(new Date(first.at).getTime());
  });

  it('reads 503 no_state as no state yet', async () => {
    window.location.hash = '#/character?demo=state-none';
    expect(await readState()).toBeNull();
    expect(await readHistory('24h', NOW)).toEqual([]);
  });

  it('reads GET /character/state/history since 24 h or 7 days ago, in epoch seconds, at agentd\'s row limit', async () => {
    const spy = install();
    const day = await readHistory('24h', NOW);
    expect(spy).toHaveBeenLastCalledWith('GET', `/character/state/history?since=${NOW_S - 86400}&limit=5000`, undefined);
    expect(day).toEqual(STATE_LOG.d24);
    expect(day.at(-1)?.cause).toBe('user_spoke');
    const week = await readHistory('7d', NOW);
    expect(spy).toHaveBeenLastCalledWith('GET', `/character/state/history?since=${NOW_S - 7 * 86400}&limit=5000`, undefined);
    expect(week).toEqual(STATE_LOG.d7);
  });

  it('lists the running character tasks from GET /agent/tasks', async () => {
    const spy = install();
    const running = await readRunningTasks();
    expect(spy).toHaveBeenCalledWith('GET', '/agent/tasks?limit=100', undefined);
    expect(running.map((t) => t.title).sort()).toEqual(['修 HostLink 断线重连', '汇总 10 月开销表']);
  });
});

describe('character state reset', () => {
  it('sends DELETE /character/state {character_id} and returns the fresh state', async () => {
    const spy = install();
    const fresh = await resetState(STATE_WITH_CAUSES);
    expect(spy).toHaveBeenCalledWith('DELETE', '/character/state', { character_id: 'si' });
    expect(fresh.causes).toEqual([]);
    expect(fresh.labels.mood).toBe('steady');
  });

  it('says 已在其他位置更新 when the character changed meanwhile', async () => {
    const other: CharacterState = { ...STATE_WITH_CAUSES, character_id: 'voice_a' };
    const e = await resetState(other).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AgentdCallError);
    expect((e as AgentdCallError).code).toBe('character_changed');
    expect(failure(e)).toEqual({ kind: 'conflict', text: '已在其他位置更新' });
  });

  it('says 后台服务未运行 only for offline, and no raw JSON for other codes', () => {
    expect(failure(new AgentdCallError(0, 'offline', undefined, null, 'offline')).text).toBe('后台服务未运行');
    expect(failure(new AgentdCallError(0, 'route_class', undefined, null, 'x')).kind).toBe('other');
    expect(failure(new AgentdCallError(503, 'no_state', undefined, { error: 'no_state' }, 'x')).text).toBe('尚未生成状态');
    expect(failure(new AgentdCallError(500, 'http_500', undefined, { error: 1 }, 'x')).text).not.toContain('{');
  });
});

const characters = [
  { id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: CHARACTER_LOOKS.si ?? [] },
  { id: 'voice_a', name: '示例甲', en: 'VOICE_A', active: false, voice: true, appearances: CHARACTER_LOOKS.voice_a ?? [] },
];

function Op(over: Partial<OperatorProps> = {}) {
  return (
    <Operator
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

describe('operator view', () => {
  it('names the activity key in words on 总览', () => {
    render(<Op pane="overview" />, { wrapper: WithQuery });
    expect(document.querySelector('[data-stage]')?.textContent).toContain('坐姿待机');
  });

  it('starts the look at what the avatar reports and leaves out the weapon switch without a host op', async () => {
    vi.spyOn(bridge.avatar, 'state').mockResolvedValue({ running: true, visible: true, scale: 1.25, clickThroughAll: false, speaking: false, characterId: 'si', appearanceId: 'uniform' });
    render(<Op pane="look" />, { wrapper: WithQuery });
    await waitFor(() => expect(within(screen.getByRole('group', { name: '外观' })).getByRole('button', { pressed: true }).textContent).toContain('制服'));
    expect(screen.queryByRole('option', { name: '武器' })).toBeNull();
  });
});

/** A motion row's 开 / 关 switch, named by the motion. */
const toggle = (name: string) => screen.getByRole('switch', { name });
/** The 开关 tab of 动作. */
const openSwitches = () => fireEvent.click(within(screen.getByRole('tablist', { name: '角色页签' })).getByRole('tab', { name: /开关/ }));
const isOn = (g: HTMLElement) => g.getAttribute('aria-checked') === 'true';
const flip = (g: HTMLElement) => fireEvent.click(g);

/** The character's motion switches with their save logic; 保存 stands in for the page's commit bar. */
function Motions({ toast }: { toast: (m: string) => void }) {
  const m = useMotions({ character: 'si', actions: MOTIONS, toast });
  return (
    <>
      <MotionSwitches groups={groupMotions(MOTIONS)} value={m.value} changed={m.changed} onToggle={m.toggle} offline={false} lock={false} />
      <button type="button" onClick={m.save}>
        保存
      </button>
    </>
  );
}

describe('motions (avatar.actions shape)', () => {
  it('lists every section in words, says 必需 for a required one with why on the foot line, and leaves out missing assets', () => {
    render(<Op />, { wrapper: WithQuery });
    const grid = screen.getByRole('grid', { name: '全部动作' });
    expect(grid.textContent).toContain('说话');
    expect(grid.textContent).toContain('移动与姿态');
    expect(grid.textContent).not.toContain('talk');
    expect(grid.querySelector('[data-motion="think"]')).toBeNull();
    openSwitches();
    const pane = screen.getByRole('region', { name: '动作开关' });
    // A required motion has no switch, 必需 in its place; why it stays on is the foot line's.
    expect(screen.queryByRole('switch', { name: '开口说话' })).toBeNull();
    const talk = pane.querySelector<HTMLElement>('[data-motion-switch="talk"]')!;
    expect(talk.textContent).toContain('必需');
    fireEvent.mouseEnter(talk);
    expect(pane.querySelector('[data-stub="SRowFoot"]')?.textContent).toContain('说话时必须有口型动作');
    expect(pane.querySelector('[data-motion-switch="think"]')).toBeNull();
  });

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

  it('shows a default-off action off and writes true when the user first turns it on', async () => {
    const attack = { id: 'attack', label: '动作展示', enabled: false, defaultEnabled: false, section: 'react', trigger: '手动', durationS: 1.5, isNew: false, missingReason: null, playable: true };
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: { attack: true }, adjusted: [] });
    render(<Op actions={[...MOTIONS, attack]} />, { wrapper: WithQuery });
    openSwitches();
    expect(isOn(toggle('动作展示'))).toBe(false);
    flip(toggle('动作展示'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith('si', { attack: true }));
    await waitFor(() => expect(isOn(toggle('动作展示'))).toBe(true));
  });

  it('names why the host refused to play', async () => {
    const toast = vi.fn();
    vi.spyOn(bridge.avatar, 'playAction').mockRejectedValue({ code: 'busy' });
    render(<Op toast={toast} />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('button', { name: /桌面预览/ }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(String(toast.mock.calls.at(-1)?.[0])).toContain('当前无法切换动作，请稍后再试');
  });

  it('says an unconfirmed play in Chinese, and a save refused with a code it does not know with that code', async () => {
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
    expect(said[0]).toContain('角色渲染进程未确认播放');
    expect(said[1]).toContain('角色渲染程序没有完成这项操作（代码 table_locked）');
    expect(said[0]).not.toContain('queue_full');
  });

  it('an adjusted reason the page does not know names the renderer and keeps the code', async () => {
    const toast = vi.fn();
    vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: { nod: true }, adjusted: [{ id: 'nod', reason: 'host_policy_x' }] });
    render(<Motions toast={toast} />);
    const nod = screen.getByRole('switch', { name: '点头附和' });
    expect(nod.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(nod);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(String(toast.mock.calls[0]?.[0])).toContain('角色渲染程序没有完成这项操作（代码 host_policy_x）');
  });

  it('a name cut by the column keeps its full text as the tooltip', () => {
    render(<MotionTable groups={groupMotions(MOTIONS)} sel="" onSel={() => {}} offline={false} lock={false} />);
    expect(screen.getByText('点头附和').getAttribute('title')).toBe('点头附和');
  });
});

const stageProps: StageProps = {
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
const ERROR_ROW = Object.fromEntries(errors.errors.map((e) => [e.code, e]));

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
    const to = vi.spyOn(bridge.character, 'switchTo');
    render(<Harness />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })));
    expect(to).toHaveBeenCalledWith('cedar');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('加载资源失败');
  });

  it('says a host reason code in Chinese at the stage it stopped', async () => {
    vi.spyOn(bridge.character, 'switchTo').mockResolvedValue({ ok: false, stage: 'prepare', reason: 'superseded' });
    render(<Harness />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('这次请求已被之后的请求取代');
    expect(alert.textContent).not.toMatch(/(?<!代码 )superseded/);
    expect(alert.textContent).toContain('中止于此步骤');
  });

  it('says 角色尚未连接 when the shell has no avatar to switch', async () => {
    vi.spyOn(bridge.character, 'switchTo').mockRejectedValue({ code: 'unavailable', detail: '角色尚未连接' });
    render(<Harness />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })));
    expect((await screen.findByRole('alert')).textContent).toContain('角色尚未连接');
  });

  it('shows the switch without made-up stage progress while it runs', async () => {
    vi.spyOn(bridge.character, 'switchTo').mockReturnValue(new Promise(noop));
    render(<Harness />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })));
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('正在切换至 示例丙');
    expect(status.textContent).not.toContain('完成');
  });

  it('says the app did not finish, with the code, for a refusal the table lacks; the English detail stays out of the line', async () => {
    vi.spyOn(bridge.character, 'switchTo').mockRejectedValue({ code: 'bundle_mismatch', detail: 'Bundle hash does not match' });
    render(<Harness />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('app 没有完成这项操作');
    expect(alert.textContent).toContain('代码 bundle_mismatch');
    expect(alert.textContent).not.toMatch(/角色渲染|Bundle hash/);
  });

  it.each(['pack_frame_missing', 'switch_timeout'])('says the renderer code %s from the shared code table', async (code) => {
    vi.spyOn(bridge.character, 'switchTo').mockResolvedValue({ ok: false, stage: 'avatar', reason: code });
    render(<Harness />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })));
    expect((await screen.findByRole('alert')).textContent).toContain(ERROR_ROW[code]!.user_reason);
  });

  it('puts an unknown code at prepare down to the backend, not the renderer, with its code', async () => {
    vi.spyOn(bridge.character, 'switchTo').mockResolvedValue({ ok: false, stage: 'prepare', reason: 'quota_exceeded' });
    render(<Harness />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'go' })));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('后台服务没有完成这项操作');
    expect(alert.textContent).toContain('代码 quota_exceeded');
    expect(alert.textContent).not.toContain('角色渲染进程未返回原因');
  });
});
