import { focusManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, ChainPlacement } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { readFits, type MotionGraph } from '../../src/pages/character/graph/graph';
import { CharacterPage } from '../../src/pages/character/Page';
import { isDisabled, whyOff } from './dom';
import type { ConfirmSpec, Toast } from '../../src/shell/feedback';
import { setNavRouter } from '../../src/shell/nav';
import { toast as pushToast, ToastHost } from '../../src/shell/toast';
import { FIDGET, IDLE, PAT, PONDER, PONDER_END, PONDER_LOOP, THINK, WAVE, canvas, click, inspector, mount as mountGraph, node, nodes, openFold, pick, pose, still, toView, toWiring, trigger } from './graphPage';
import { mountPage } from './mountPage';

const TO_RELAX = 'relax_in_a';
const KEY = 'si@1.2.42#0';
const POSES = {
  [IDLE]: still(0),
  [THINK]: still(1),
  [PONDER]: { start: pose(0), end: pose(5) },
  [PONDER_LOOP]: { start: pose(6), end: pose(9) },
  [PONDER_END]: { start: pose(7), end: pose(0) },
  [FIDGET]: still(5),
  [WAVE]: still(20),
};
const PACK = structuredClone({ chains: MOTION_GRAPH.chains, edges: MOTION_GRAPH.edges });

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;
let ask: Mock<(s: ConfirmSpec) => void>;

const mount = () => mountGraph(toast, { ask });
const cand = (clip: string) => inspector().querySelector<HTMLElement>(`[data-cand="${clip}"]`)!;
const ponderNodes = () => nodes().filter((n) => n.dataset.node!.startsWith('seg/ponder_start/')).map((n) => n.getAttribute('aria-label')!.split('，')[0]);
const step = (name: '撤销' | '重做') => click(screen.getByRole('button', { name }));
/** The window comes back to the front, which reads the graph again. */
const refocus = () =>
  act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
beforeEach(() => {
  Object.assign(MOTION_GRAPH, structuredClone(PACK), { poses: POSES, package_key: KEY, chain_links: {} });
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  toast = vi.fn<Toast>();
  ask = vi.fn((s: ConfirmSpec) => s.onConfirm());
});
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  const g = MOTION_GRAPH as Record<string, unknown>;
  delete g.poses;
  g.package_key = 'si@1.0.0#0';
  delete window.agenticComplex;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('动作编排 › 改结构', () => {
  const insertFidget = async (open: () => Promise<unknown> = mount) => {
    await open();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
  };

  const replaceEnd = async (clip: string) => {
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    await click(within(cand(clip)).getByRole('button', { name: '替换' }));
    await waitFor(() => expect(nodes().some((n) => n.getAttribute('aria-label')!.startsWith('挥手'))).toBe(true));
  };

  it('keeps an inserted segment at once, and undoes and redoes it', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    await insertFidget();
    const insert = { op: 'insert', chain: PONDER, index: 1, clip: FIDGET };
    expect(apply).toHaveBeenCalledExactlyOnceWith({ character: 'si', package_key: KEY, edits: [insert] });
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]));
    await step('撤销');
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, PONDER_END]));
    expect(apply.mock.lastCall![0]).toMatchObject({ links: {}, edits: [] });
    await step('重做');
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]));
  });

  it('keeps an earlier edit when a later one is undone', async () => {
    await insertFidget();
    await replaceEnd(WAVE);
    await step('撤销');
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]));
  });

  it('keeps every edit when an undo is refused', async () => {
    await insertFidget();
    await replaceEnd(WAVE);
    vi.spyOn(bridge.avatar.motionChain, 'apply').mockRejectedValueOnce({ code: 'failed', detail: '无法写入动作设置文件' });
    await step('撤销');
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('没有改成：无法写入动作设置文件', { severity: 'danger', about: [expect.stringMatching(/^graph:/)] }));
    expect(MOTION_GRAPH.chains[PONDER]!.map((s) => s.clip)).toEqual([PONDER, FIDGET, PONDER_LOOP, WAVE]);
  });

  it('does not restore the chains of the package that replaced hers while an edit before it was being sent', async () => {
    await insertFidget();
    let sent!: () => void;
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply').mockReturnValueOnce(new Promise((r) => (sent = () => r({}))));
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    await click(within(cand(WAVE)).getByRole('button', { name: '替换' }));
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
    await click(screen.getByRole('button', { name: '恢复原样' }));
    Object.assign(MOTION_GRAPH, { package_key: 'si@1.2.43#0' });
    await refocus();
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true));
    await act(async () => {
      sent();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(apply).toHaveBeenCalledOnce();
    await waitFor(() => expect(toast).toHaveBeenCalledWith('没有改成：角色包刚被别处改过，已重新读取，请再改一次', { severity: 'danger', about: [expect.stringMatching(/^graph:/)] }));
  });

  it('keeps the notice of an undo that was refused while something else is saved, until it is undone', async () => {
    toast.mockImplementation(pushToast);
    render(<ToastHost />);
    await insertFidget();
    vi.spyOn(bridge.avatar.motionChain, 'apply').mockRejectedValueOnce({ code: 'failed', detail: '无法写入动作设置文件' });
    await step('撤销');
    const notice = () => screen.queryByText('没有改成：无法写入动作设置文件');
    await waitFor(() => expect(notice()).not.toBeNull());
    await replaceEnd(WAVE);
    expect(notice()).not.toBeNull();
    await step('撤销');
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]));
    expect(notice()).not.toBeNull();
    await step('撤销');
    await waitFor(() => expect(notice()).toBeNull());
  });

  it('undoes only the change made here when her pack had edits already', async () => {
    await bridge.avatar.motionChain.apply({ character: 'si', package_key: KEY, edits: [{ op: 'insert', chain: PONDER, index: 1, clip: FIDGET }] });
    await mount();
    await toView('思考');
    await replaceEnd(WAVE);
    await step('撤销');
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]));
  });

  it('puts another clip in the place of one just put in, whose own chain is as it was again', async () => {
    await insertFidget();
    await replaceEnd(WAVE);
    await pick(node('挥手'));
    await openFold('替换或前插');
    await click(within(cand(PAT)).getByRole('button', { name: '替换' }));
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PAT]));
    expect(MOTION_GRAPH.chain_links).not.toHaveProperty(WAVE);
  });

  it('offers only the clips agentd would take, each with the changes it would take', async () => {
    const real = bridge.agentd.request;
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, ...rest) => {
      if (!path.endsWith('/fits')) return real(method, path, ...rest);
      const { edits } = rest[0] as { edits: ChainPlacement[] };
      return { status: 200, body: { taken: edits.map((e) => e.index === 1 && e.op === 'insert' && e.clip === FIDGET) } };
    });
    await mount();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    await waitFor(() => expect(cand(FIDGET)).not.toBeNull());
    expect([...inspector().querySelectorAll('[data-cand]')]).toEqual([cand(FIDGET)]);
    expect(within(cand(FIDGET)).getAllByRole('button').map((b) => b.textContent)).toEqual(['前插']);
    expect(within(inspector()).queryByRole('button', { name: /^可衔接片段/ })).toBeNull();
  });

  it('asks again which clips fit when a package of the same version lists others', async () => {
    const asked = () => openFold('替换或前插');
    await mount();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    await asked();
    await waitFor(() => expect(cand(FIDGET)).not.toBeNull());
    // The nearest first: WAVE loops now, which the mock's agentd takes nowhere, and comes before FIDGET.
    const wave = MOTION_GRAPH.clips.find((c) => c.name === WAVE)!;
    Object.assign(wave, { loop: true });
    Object.assign(MOTION_GRAPH, { poses: { ...POSES, [WAVE]: still(5), [FIDGET]: still(20) } });
    try {
      await refocus();
      await waitFor(() => expect([cand(FIDGET), cand(WAVE)]).toEqual([expect.any(HTMLElement), null]));
    } finally {
      Object.assign(wave, { loop: false });
    }
  });

  it('asks agentd about many clips in lots it takes, and keeps their order', async () => {
    const lots: number[] = [];
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (_method, _path, body) => {
      const { edits } = body as { edits: ChainPlacement[] };
      lots.push(edits.length);
      return edits.length > 2048 ? { status: 400, body: { error: 'invalid_request' } } : { status: 200, body: { taken: edits.map((e) => e.index % 3 === 0) } };
    });
    const edits = Array.from({ length: 5000 }, (_, index): ChainPlacement => ({ op: 'insert', chain: PONDER, index, clip: FIDGET }));
    expect(await readFits(MOTION_GRAPH as unknown as MotionGraph, edits)).toEqual(edits.map((e) => e.index % 3 === 0));
    expect(lots).toEqual([2048, 2048, 904]);
  });

  it('leaves the chain as it was when an edit is refused, and says why under its button', async () => {
    vi.spyOn(bridge.avatar.motionChain, 'apply').mockRejectedValueOnce({ code: 'chain_refused', detail: JSON.stringify([{ edit: 0, reason: `stance_breaks:${FIDGET}>${WAVE}` }]) });
    await insertFidget();
    expect(within(cand(FIDGET)).getByRole('alert').textContent).toBe('没有改成：「fidget_a」播完的姿势接不上「挥手」开头的姿势');
    expect(toast).not.toHaveBeenCalled();
    expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, PONDER_END]);
    expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true);
  });

  it('does not undo over chains it did not make, once something else rewrote the pack', async () => {
    await insertFidget();
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(false));
    Object.assign(MOTION_GRAPH, { package_key: 'si@1.2.43#1733550000000000000' });
    await refocus();
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true));
  });

  it('keeps a hold still being dragged when the page is left', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    Object.assign(MOTION_GRAPH.clips.find((c) => c.name === PONDER_LOOP)!, { origin: 'imported' });
    try {
      const { unmount } = await mount();
      await toView('思考');
      await pick(node(PONDER_LOOP));
      fireEvent.change(within(inspector()).getByRole('slider', { name: /保持秒数$/ }), { target: { value: '4' } });
      unmount();
      await waitFor(() => expect(apply.mock.lastCall![0].edits).toEqual([{ op: 'set', clip: PONDER_LOOP, hold: 4 }]));
    } finally {
      Object.assign(MOTION_GRAPH.clips.find((c) => c.name === PONDER_LOOP)!, { origin: 'game' });
    }
  });

  it('saves a hold set just before it is set by rounds, and a hold by rounds without one more', async () => {
    Object.assign(MOTION_GRAPH.clips.find((c) => c.name === PONDER_LOOP)!, { origin: 'imported' });
    Object.assign(MOTION_GRAPH.chains.ponder_start[1]!, { length_s: 2.333 });
    // The fake keeps the lengths it was made over.
    bridge = window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    await mount();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    const slider = () => within(inspector()).getByRole('slider', { name: /保持秒数$/ });
    fireEvent.change(slider(), { target: { value: '3' } });
    await click(within(inspector()).getByRole('radio', { name: '圈数' }));
    await waitFor(() => expect(apply.mock.lastCall?.[0].edits).toEqual([{ op: 'set', clip: PONDER_LOOP, hold: 3 }]));
    expect(slider().getAttribute('max')).toBe('4');
    fireEvent.change(slider(), { target: { value: '2' } });
    await waitFor(() => expect(apply.mock.lastCall![0].edits).toEqual([{ op: 'set', clip: PONDER_LOOP, hold: 4.666 }]));
  });

  it('restores the pack only once agreed, and offers it for changed chains only', async () => {
    ask.mockImplementation(() => {});
    await insertFidget();
    await click(await screen.findByRole('button', { name: '恢复原样' }));
    expect(ponderNodes()).toContain(FIDGET);
    await act(async () => ask.mock.lastCall![0].onConfirm());
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, PONDER_END]));
    expect(screen.queryByRole('button', { name: '恢复原样' })).toBeNull();
  });

  it('puts a clip dropped from the library into the chain where it lands', async () => {
    const dropOn = async (id: string, el: HTMLElement) => {
      const [x, y] = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(el.style.transform)!.slice(1).map(Number) as [number, number];
      const data = { types: ['application/x-motion-clip'], getData: () => id };
      // The canvas sits at the client origin in jsdom; the world is moved by the view.
      const world = canvas().querySelector<HTMLElement>('[data-world]')!.style.transform;
      const [vx, vy, z] = /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([-\d.]+)\)/.exec(world)!.slice(1).map(Number) as [number, number, number];
      for (const type of ['dragover', 'drop']) {
        const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: vx + (x + 10) * z, clientY: vy + (y + 10) * z });
        Object.defineProperty(e, 'dataTransfer', { value: data });
        await act(async () => void canvas().dispatchEvent(e));
      }
    };
    await mount();
    await toView('思考');
    await dropOn(PAT, nodes().find((n) => n.dataset.node === `back/${PONDER}`)!);
    await waitFor(() => expect(ponderNodes()).toContain(PAT));
    await dropOn('spin_gen_a', node(PONDER_END));
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, 'spin_gen_a', PONDER_END, PAT]));
  });
});

describe('动作编排 › 触发和播放参数', () => {
  const stored = () => bridge.avatar.motionOverrides.get('si');
  const often = (pool: string, clip: string) => within(inspector()).getByRole('slider', { name: `「${pool}」中「${clip}」出现多少` });

  it('saves how often a motion comes as it is set, with the others at their share, and undoes and redoes it', async () => {
    await mount();
    await toView('思考');
    await pick(trigger('思考中'));
    // The pack's weights 1 and 2.
    fireEvent.change(often('思考中', THINK), { target: { value: '9' } });
    await waitFor(async () => expect((await stored()).pools).toEqual({ 'session.thinking': [{ clip: THINK, weight: 10 }, { clip: PONDER, weight: 2 }] }));
    await step('撤销');
    await waitFor(async () => expect((await stored()).pools).toEqual({}));
    await step('重做');
    await waitFor(async () => expect((await stored()).pools['session.thinking']![0]).toEqual({ clip: THINK, weight: 10 }));
  });

  it('undoes only its own value when others were changed elsewhere since', async () => {
    await mount();
    await toView('思考');
    await pick(trigger('思考中'));
    fireEvent.change(often('思考中', THINK), { target: { value: '9' } });
    await waitFor(async () => expect((await stored()).pools).toHaveProperty(['session.thinking']));
    await bridge.avatar.motionOverrides.set('si', KEY, { ...(await stored()), blend_in: { [WAVE]: 0.5 } });
    const read = vi.spyOn(bridge.avatar.motionOverrides, 'get');
    await refocus();
    await waitFor(() => expect(read).toHaveBeenCalled());
    await act(async () => void (await read.mock.results[0]!.value));
    await step('撤销');
    await waitFor(async () => expect(await stored()).toEqual({ pools: {}, blend_in: { [WAVE]: 0.5 } }));
  });

  it('can still undo a chain edit made while a value was being refused, and a value set while a chain edit was being undone', async () => {
    let refuse!: (e: unknown) => void;
    vi.spyOn(bridge.avatar.motionOverrides, 'set').mockReturnValueOnce(new Promise((_, no) => (refuse = no)));
    await mount();
    await toView('思考');
    await pick(trigger('思考中'));
    fireEvent.change(often('思考中', THINK), { target: { value: '7' } });
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
    await waitFor(() => expect(ponderNodes()).toContain(FIDGET));
    await act(async () => refuse({ code: 'failed', detail: '' }));
    let undone!: () => void;
    const apply = bridge.avatar.motionChain.apply;
    vi.spyOn(bridge.avatar.motionChain, 'apply').mockImplementationOnce(async (r) => {
      await new Promise<void>((go) => (undone = go));
      return apply(r);
    });
    await step('撤销');
    await pick(trigger('思考中'));
    fireEvent.change(often('思考中', THINK), { target: { value: '9' } });
    await act(async () => undone());
    await waitFor(() => expect(ponderNodes()).not.toContain(FIDGET));
    await waitFor(async () => expect((await stored()).pools).toHaveProperty(['session.thinking']));
    await step('撤销');
    await waitFor(async () => expect((await stored()).pools).toEqual({}));
  });

  it('keeps a chain edit whose undo is refused, and the value set meanwhile, each undone in its turn', async () => {
    await mount();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
    await waitFor(() => expect(ponderNodes()).toContain(FIDGET));
    let refuse!: (e: unknown) => void;
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply').mockReturnValueOnce(new Promise((_, no) => (refuse = no)));
    await step('撤销');
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
    await pick(trigger('思考中'));
    fireEvent.change(often('思考中', THINK), { target: { value: '9' } });
    await waitFor(async () => expect((await stored()).pools).toHaveProperty(['session.thinking']));
    await act(async () => refuse({ code: 'failed', detail: '' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    await step('撤销');
    await waitFor(async () => expect((await stored()).pools).toEqual({}));
    expect(ponderNodes()).toContain(FIDGET);
    await step('撤销');
    await waitFor(() => expect(ponderNodes()).not.toContain(FIDGET));
  });

  it('offers a chain edit again whose redo is refused, and keeps the value set meanwhile', async () => {
    await mount();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
    await waitFor(() => expect(ponderNodes()).toContain(FIDGET));
    await step('撤销');
    await waitFor(() => expect(ponderNodes()).not.toContain(FIDGET));
    let refuse!: (e: unknown) => void;
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply').mockReturnValueOnce(new Promise((_, no) => (refuse = no)));
    await step('重做');
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
    await pick(trigger('思考中'));
    fireEvent.change(often('思考中', THINK), { target: { value: '9' } });
    await waitFor(async () => expect((await stored()).pools).toHaveProperty(['session.thinking']));
    await act(async () => refuse({ code: 'failed', detail: '' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    await step('重做');
    await waitFor(() => expect(ponderNodes()).toContain(FIDGET));
    expect((await stored()).pools).toHaveProperty(['session.thinking']);
  });

  it('offers a chain edit again that was undone while a value was being refused', async () => {
    await mount();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
    await waitFor(() => expect(ponderNodes()).toContain(FIDGET));
    let refuse!: (e: unknown) => void;
    vi.spyOn(bridge.avatar.motionOverrides, 'set').mockReturnValueOnce(new Promise((_, no) => (refuse = no)));
    await pick(trigger('思考中'));
    fireEvent.change(often('思考中', THINK), { target: { value: '9' } });
    await step('撤销');
    await step('撤销');
    await waitFor(() => expect(ponderNodes()).not.toContain(FIDGET));
    await act(async () => refuse({ code: 'failed', detail: '' }));
    expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true);
    await step('重做');
    await waitFor(() => expect(ponderNodes()).toContain(FIDGET));
  });

  it('puts a value back and says why under it when it cannot be stored, and keeps the newest of a drag', async () => {
    let refuse!: (e: unknown) => void;
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set').mockReturnValueOnce(new Promise((_, no) => (refuse = no)));
    await mount();
    await toView('思考');
    await pick(trigger('思考中'));
    const before = (often('思考中', THINK) as HTMLInputElement).value;
    fireEvent.change(often('思考中', THINK), { target: { value: '7' } });
    expect((often('思考中', THINK) as HTMLInputElement).value).toBe('7');
    await act(async () => refuse({ code: 'failed', detail: '无法写入动作设置文件' }));
    expect(within(inspector().querySelector<HTMLElement>(`[data-entry="${THINK}"]`)!).getByRole('alert').textContent).toBe('没有改成：无法写入动作设置文件');
    expect((often('思考中', THINK) as HTMLInputElement).value).toBe(before);
    expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true);
    for (const value of ['6', '7', '8', '9']) fireEvent.change(often('思考中', THINK), { target: { value } });
    await waitFor(() => expect(set.mock.lastCall![2].pools['session.thinking']![0]!.weight).toBe(10));
    await step('撤销');
    await waitFor(async () => expect((await stored()).pools).toEqual({}));
  });

  it('reads the new package when a change is refused as made on the one before it, and makes the next on it', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set').mockRejectedValueOnce({ code: 'stale' });
    const read = vi.spyOn(bridge.avatar.motionOverrides, 'get');
    await mount();
    await toView('思考');
    await pick(trigger('思考中'));
    const drag = (v: string) => act(async () => void fireEvent.change(often('思考中', THINK), { target: { value: v } }));
    Object.assign(MOTION_GRAPH, { package_key: 'si@1.2.43#0' });
    await drag('7');
    expect(within(inspector().querySelector<HTMLElement>(`[data-entry="${THINK}"]`)!).getByRole('alert').textContent).toBe('没有改成：角色包刚被别处改过，已重新读取，请再改一次');
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await drag('8');
    await waitFor(() => expect(set.mock.calls.map(([, key]) => key)).toEqual([KEY, 'si@1.2.43#0']));
  });

  it('sends nothing made on her old package once it is replaced, says so, and changes the new one only from what is kept of it', async () => {
    let first!: () => void;
    let read!: () => void;
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set').mockReturnValueOnce(new Promise((r) => (first = () => r({ adjusted: [] }))));
    await mount();
    await toView('思考');
    await pick(trigger('思考中'));
    const value = () => (often('思考中', THINK) as HTMLInputElement).value;
    const drag = (v: string) => act(async () => void fireEvent.change(often('思考中', THINK), { target: { value: v } }));
    await drag('7');
    await drag('9');
    const kept = { pools: { 'session.thinking': [{ clip: THINK, weight: 0.1 }, { clip: PONDER, weight: 2 }, { clip: FIDGET, weight: 1 }] }, blend_in: {} };
    vi.spyOn(bridge.avatar.motionOverrides, 'get').mockReturnValue(new Promise((r) => (read = () => r(kept))));
    Object.assign(MOTION_GRAPH, { package_key: 'si@1.2.43#0' });
    await refocus();
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true));
    await drag('8');
    await act(async () => first());
    expect(toast).toHaveBeenCalledWith('没有改成：角色包刚被别处改过，已重新读取，请再改一次', { severity: 'danger', about: [expect.stringMatching(/^graph:/)] });
    await act(async () => read());
    await waitFor(() => expect(value()).toBe('1'));
    expect(set).toHaveBeenCalledTimes(1);
    await drag('5');
    await waitFor(() => expect(set.mock.lastCall![2].pools['session.thinking']).toEqual([{ clip: THINK, weight: 1 }, { clip: PONDER, weight: 2 }, { clip: FIDGET, weight: 1 }]));
  });

  it.each([
    [{ offline: true }, '角色未在桌面上运行，请先启动角色'],
    [{ switching: true }, '角色切换中'],
  ])('locks every write with %o, says why, and can still be browsed', async (o, why) => {
    await mountGraph(toast, o);
    await toView('思考');
    await pick(trigger('思考中'));
    for (const el of [often('思考中', THINK), screen.getByRole('button', { name: '向「思考中」添加动作链' })]) expect([isDisabled(el), whyOff(el)]).toEqual([true, why]);
  });

  /** The rows of the open trigger's motions: name, share, why it never plays. */
  const rows = () => [...inspector().querySelectorAll<HTMLElement>('[data-entry]')].map((x) => [x.dataset.entry, /(\d+%|已关)/.exec(x.textContent!)?.[0], /不会播：.*/.exec(x.textContent!)?.[0]]);

  it('says of a motion its trigger never plays why, leaves it out of the shares, and offers none like it', async () => {
    MOTION_GRAPH.refusals.stand![THINK] = 'stance_mismatch';
    try {
      await bridge.avatar.motionOverrides.set('si', KEY, { pools: { 'idle.t1': [FIDGET, THINK, PAT].map((clip) => ({ clip, weight: 1 })) }, blend_in: {} });
      await mount();
      await pick(trigger('站着 · 刚歇下'));
      expect(rows()).toEqual([[FIDGET, '50%', undefined], [THINK, undefined, '不会播：它开头的姿势和这里不一样'], [PAT, '50%', undefined]]);
      await click(within(inspector()).getByRole('button', { name: /^向.*添加/ }));
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([TO_RELAX, PONDER, '挥手']);
    } finally {
      delete MOTION_GRAPH.refusals.stand![THINK];
    }
  });

  it('shows a clip-level pool rejection when the graph table lacks it, and suppresses duplicate warnings when it already does', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set').mockResolvedValueOnce({
      adjusted: [{ kind: 'pool', key: 'session.thinking', clip: THINK, reason: 'no_return' }],
    });
    await mount();
    await toView('思考');
    await pick(trigger('思考中'));
    // Remove PONDER so THINK is the only entry left, proving single-entry rows also surface the rejection.
    await click(within(inspector()).getByRole('button', { name: `移除「${PONDER}」` }));
    await waitFor(() =>
      expect(within(inspector().querySelector<HTMLElement>(`[data-entry="${THINK}"]`)!).getByRole('alert').textContent).toBe('不会播：播完回不到原来的姿势'),
    );
    expect(toast).toHaveBeenCalledWith('1 项未生效', { severity: 'warning' });

    toast.mockClear();
    MOTION_GRAPH.refusals.stand![THINK] = 'no_return';
    try {
      set.mockResolvedValueOnce({
        adjusted: [{ kind: 'pool', key: 'session.thinking', clip: THINK, reason: 'no_return' }],
      });
      await click(within(inspector()).getByRole('button', { name: '恢复默认' }));
      await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
      expect(toast).not.toHaveBeenCalled();
    } finally {
      delete MOTION_GRAPH.refusals.stand![THINK];
    }
  });

  it('shares the draws among the motions that are on, and says which is off', async () => {
    await bridge.avatar.setActionSwitches('si', { [PONDER]: false });
    await mount();
    await toView('思考');
    await pick(trigger('思考中'));
    await waitFor(() => expect(rows()).toEqual([[THINK, '100%', undefined], [PONDER, '已关', undefined]]));
  });

  it('says once how many draws a trigger does not repeat, and names a part after its motion', async () => {
    const tier = MOTION_GRAPH.pools.find((p) => p.key === 'idle.t1') as { no_repeat?: number };
    const clip = MOTION_GRAPH.clips.find((c) => c.name === FIDGET) as { title: string; part?: string };
    tier.no_repeat = 3;
    Object.assign(clip, { title: '挠头', part: 'start' });
    try {
      await mount();
      const pane = await pick(trigger('站着 · 刚歇下'));
      expect(within(pane).getAllByText(/最近 3 条/)).toHaveLength(1);
      expect(within(pane).getByText('挠头 · 起')).toBeTruthy();
    } finally {
      delete tier.no_repeat;
      delete clip.part;
      clip.title = FIDGET;
    }
  });

  it('keeps the last motion of a pool', async () => {
    await mount();
    await pick(trigger('站着 · 刚歇下'));
    await click(within(inspector()).getByRole('button', { name: `移除「${FIDGET}」` }));
    expect(inspector().querySelector(`[data-entry="${FIDGET}"]`)).not.toBeNull();
    expect((await stored()).pools).toEqual({});
  });

  it('stays open when reading the graph again fails, and says so above it', async () => {
    await mount();
    await pick(trigger('站着 · 刚歇下'));
    vi.spyOn(bridge.agentd, 'request').mockRejectedValue({ code: 'internal', detail: 'down' });
    await refocus();
    await waitFor(() => expect(screen.getByText(/^读取动作编排失败/)).toBeTruthy());
    expect(inspector().querySelector(`[data-entry="${FIDGET}"]`)).not.toBeNull();
  });

  it('does not read her edits while agentd is away, and reads them once it is back', async () => {
    const now = await bridge.app.runtime();
    const heard = new Set<(s: RuntimeSnapshot) => void>();
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (heard.add(cb), cb(now), () => heard.delete(cb)));
    const agentd = (agentd_connection: RuntimeSnapshot['agentd_connection']) => act(async () => heard.forEach((cb) => cb({ ...now, agentd_connection })));
    const read = vi.spyOn(bridge.avatar.motionOverrides, 'get');
    await mount();
    read.mockClear();
    await agentd('offline');
    await refocus();
    expect(read).not.toHaveBeenCalled();
    canvas();
    await agentd('connected');
    await refocus();
    expect(read).toHaveBeenCalled();
  });

  it('saves a cleared blend over the stored set, whose other values stay', async () => {
    await bridge.avatar.motionOverrides.set('si', KEY, { pools: {}, blend_in: { [PAT]: 0.8, [IDLE]: 0.6 } });
    await mount();
    await toView('点击与进场');
    const pane = await pick(node(PAT));
    await click(within(pane).getByRole('button', { name: '恢复默认' }));
    await waitFor(async () => expect(await stored()).toEqual({ pools: {}, blend_in: { [IDLE]: 0.6 } }));
  });

  it('lists an event pool the pack leaves empty, and takes a motion into it', async () => {
    await mount();
    await toView('点击与进场');
    await waitFor(() => expect(trigger('点击脸颊')).toBeTruthy());
    const ins = await pick(trigger('点击脸颊'));
    await click(within(ins).getByRole('button', { name: /添加/ }));
    await click(screen.getByRole('option', { name: PAT }));
    await waitFor(async () => expect((await stored()).pools).toEqual({ 'click.cheek': [{ clip: PAT, weight: 1 }] }));
  });

  it('names what her gestures as she speaks are for', async () => {
    await mount();
    await toView('说话手势');
    await waitFor(() => expect(trigger('对话手势 开心')).toBeTruthy());
    expect(trigger('对话手势 平时')).toBeTruthy();
  });
});

describe('动作编排 › 动作开关', () => {
  it('switches a chain that belongs to no action by itself, and shows it off when opened again', async () => {
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches');
    const own = async () => {
      const view = await mount();
      await toView('思考');
      return { view, at: await within(await pick(node(PONDER_END))).findByRole('switch') };
    };
    const { view, at } = await own();
    expect(at.getAttribute('aria-checked')).toBe('true');
    await click(at);
    expect(set).toHaveBeenCalledExactlyOnceWith('si', { [PONDER]: false });
    view.unmount();
    expect((await own()).at.getAttribute('aria-checked')).toBe('false');
  });

  it('flips her action at once: 动作库 shows the same, and a flip there is the one shown here', async () => {
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches');
    const { router } = mountPage(CharacterPage, '/?still=1&pane=chain');
    setNavRouter(router);
    const inGraph = async () => {
      await screen.findByRole('radio', { name: '接线图' });
      await toWiring();
      await toView('点击与进场');
      return within(await pick(node('挥手'))).findByRole('switch', { name: '挥手' });
    };
    await click(await inGraph());
    expect(set).toHaveBeenCalledExactlyOnceWith('si', { wave: false });
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    await act(async () => void router.navigate({ search: { still: '1', pane: 'motion' } as never }));
    await screen.findByRole('switch', { name: '挥手' });
    const row = () => within(document.querySelector<HTMLElement>('[data-motion="wave"]')!).getByRole('switch');
    await waitFor(() => expect(row().getAttribute('aria-checked')).toBe('false'));
    await click(row());
    await act(async () => void router.navigate({ search: { still: '1', pane: 'chain' } as never }));
    expect((await inGraph()).getAttribute('aria-checked')).toBe('true');
  });
});

describe('动作编排 › 入口', () => {
  it('keeps a moved block where it was put after the page is left, until 整理', async () => {
    const { unmount } = await mount();
    const home = nodes()[0]!.style.cssText;
    await click(nodes()[0]!);
    fireEvent.keyDown(nodes()[0]!, { key: 'ArrowRight' });
    const moved = nodes()[0]!.style.cssText;
    expect(moved).not.toBe(home);
    unmount();
    await mount();
    expect(nodes()[0]!.style.cssText).toBe(moved);
    await click(screen.getByRole('button', { name: '整理' }));
    expect(nodes()[0]!.style.cssText).toBe(home);
  });

  it('gives the shell the timeline stage cell as the one preview layer, and goes back to 动作库 on Esc', async () => {
    const { router } = mountPage(CharacterPage, '/?still=1&pane=chain');
    setNavRouter(router);
    await screen.findByRole('radio', { name: '接线图' });
    await toWiring();
    const layers = document.querySelectorAll('[data-preview-layer]');
    expect(layers).toHaveLength(1);
    expect(layers[0]!.closest('[data-timeline]')).not.toBeNull();
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    await waitFor(() => expect(new URLSearchParams(router.state.location.searchStr).get('pane')).toBe('motion'));
  });
});
