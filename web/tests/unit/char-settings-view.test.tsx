import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeProcess, RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import type { CharTab } from '../../src/pages/settings/sections';
import { useNative } from '../../src/data/settings';
import { RowControl } from '../../src/pages/settings/controls';
import { useSettingsModel } from '../../src/pages/settings/model';
import { SettingsOverlays } from '../../src/pages/settings/SettingsOverlays';
import type { SchemaRow } from '../../src/pages/settings/native';
import { SettingsCtx, type PageReset, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { CharGroup } from '../../src/pages/settings/groups/Character';
import { Btn } from '../../src/ui';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey } from '../../src/shell/plugins';
import { toast as shellToast } from '../../src/shell/toast';
import { isDisabled, whyOff } from './dom';
import { pluginsReset, setPlugins } from './plugins';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

const toast = vi.mocked(shellToast);

beforeEach(() => {
  localStorage.clear();
  toast.mockClear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  vi.useRealTimers();
  localStorage.clear();
  window.location.hash = '';
});

const client = () => createQueryClient();
// Sliders throttle and hold their sends on setTimeout; cases about that timing run this clock by hand.
const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** The settings page as far as the group needs it: the model, its confirms and 恢复默认. */
function Bar({ tab }: { tab: CharTab }) {
  const [reset, setPageReset] = useState<PageReset | null>(null);
  const { data: native, isError: nativeErr } = useNative();
  const model = useSettingsModel({ native });
  return (
    <SettingsCtx.Provider value={{ setPageReset, model, native, nativeErr } as unknown as SettingsCtxValue}>
      <CharGroup tab={tab} />
      <SettingsOverlays model={model} />
      <output data-testid="ok">{model.ok}</output>
      {reset && reset.n > 0 && (
        <Btn size="sm" onClick={reset.run}>
          {`恢复默认（${reset.n}）`}
        </Btn>
      )}
    </SettingsCtx.Provider>
  );
}

function view(tab: CharTab) {
  render(
    <QueryClientProvider client={client()}>
      <Bar tab={tab} />
    </QueryClientProvider>,
  );
}

const resetBtn = () => screen.queryByRole('button', { name: /^恢复默认（/ }) as HTMLButtonElement | null;

describe('CharGroup', () => {
  it('keeps her clear of the main window while it is open, and lets go once it is closed', async () => {
    const keep = vi.spyOn(getBridge().avatar, 'keepClearOfMain');
    view('render');
    await screen.findByRole('region', { name: '画质与性能' });
    expect(keep.mock.lastCall).toEqual([true]);
    cleanup();
    expect(keep.mock.lastCall).toEqual([false]);
  });

  it('sets her standing line in full body once the slider rests, puts it back when she did not take it, and has no such row in half body', async () => {
    const set = vi.spyOn(getBridge().avatar, 'setGround');
    view('render');
    const line = await screen.findByRole<HTMLInputElement>('slider', { name: '地面高度' });
    await waitFor(() => expect(line.disabled).toBe(false));
    fireEvent.change(line, { target: { value: '40' } });
    await waitFor(() => expect(set.mock.calls).toEqual([[40]]));
    set.mockRejectedValueOnce({ code: 'failed', detail: '角色未连接' });
    fireEvent.change(line, { target: { value: '90' } });
    await waitFor(() => expect(toast).toHaveBeenCalledWith('地面高度未完成：角色未连接', { severity: 'danger' }));
    expect(line.value).toBe('40');
    cleanup();
    await getBridge().settings.save({ 'beh.framing': 'bust' });
    view('render');
    await screen.findByRole('slider', { name: '角色大小' });
    expect(screen.queryByRole('slider', { name: '地面高度' })).toBeNull();
  });

  it.each([
    [{ error: 'write_failed' }, /^未能保存「泛光」：没能写入设置文件，这次修改没有保存.*关掉正在使用 config\.json 的程序/],
    [{ error: 'refused', message: '「⌘M」已用于「静音」' }, /^未能保存「泛光」：「⌘M」已用于「静音」$/],
  ])('keeps the saved value and says why when a save is refused: %o', async (refusal, words) => {
    vi.spyOn(getBridge().settings, 'save').mockResolvedValue({ restart: 'none', values: {}, notApplied: [], ...refusal });
    view('render');
    const bloom = await screen.findByRole('switch', { name: '泛光' });
    fireEvent.click(bloom);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(words), expect.anything()));
    expect(bloom.getAttribute('aria-checked')).toBe('true');
  });

  it('shows no made-up values while they cannot be read', async () => {
    vi.spyOn(getBridge().settings, 'read').mockRejectedValue({ code: 'config_unreadable', detail: 'config.json' });
    view('render');
    await waitFor(() => expect(document.querySelector('[data-stub="Skel"][data-still]')).toBeTruthy());
    expect(screen.queryByRole('switch', { name: '泛光' })).toBeNull();
  });

  it('hands the foot 恢复默认 with the changed rows\' count, puts the group back with it, and takes it back once none is changed', async () => {
    setDevMode(false);
    const save = vi.spyOn(getBridge().settings, 'save');
    view('render');
    await screen.findByRole('switch', { name: '自动近景切换' });
    expect(resetBtn()).toBeNull();
    fireEvent.keyDown(screen.getByRole('slider', { name: '主光方向' }), { key: 'ArrowUp' });
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 0, 'rnd.lightPitch': 1 }));
    fireEvent.click(screen.getByRole('switch', { name: '自动近景切换' }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.closeup': 'events' }));
    await waitFor(() => expect(resetBtn()?.textContent).toBe('恢复默认（2）'));
    fireEvent.click(resetBtn()!);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.lightPitch': 0, 'rnd.closeup': 'off' }));
    await waitFor(() => expect(resetBtn()).toBeNull());
  });

  it('lists the photo filters the app has by name, and the outfield light says which rows it leaves unused', async () => {
    document.documentElement.dataset.kit = '';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ filters: [{ id: 'cold', name: { 'zh-Hans': '冷色', en: 'Cold', ja: '寒色' } }] })));
    try {
      const save = vi.spyOn(getBridge().settings, 'save');
      view('render');
      const row = (id: string) => document.querySelector<HTMLElement>(`[data-row="${id}"]`)!;
      const filter = await screen.findByRole('button', { name: '拍照滤镜' });
      await waitFor(() => expect(filter.hasAttribute('disabled')).toBe(false));
      expect(filter.textContent).toContain('不加');
      fireEvent.click(filter);
      fireEvent.click(await screen.findByRole('option', { name: '冷色' }));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.filter': 'cold' }));
      expect(row('rnd.outfieldClock').title).toBe('请先开启「野外光」');
      fireEvent.click(screen.getByRole('switch', { name: '野外光' }));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.outfield': true }));
      await waitFor(() => expect(row('rnd.outfieldClock').getAttribute('aria-disabled')).toBeNull());
      for (const id of ['rnd.lights', 'rnd.rim', 'rnd.shadeColor']) expect(row(id).title).toBe('「野外光」打开时用不到');
    } finally {
      delete document.documentElement.dataset.kit;
      vi.unstubAllGlobals();
    }
  });

  it('an app without the pictures shows the outfield light and the photo filter off with the reason, whatever is saved', async () => {
    await getBridge().settings.save({ 'rnd.outfield': true, 'rnd.filter': 'cold' });
    view('render');
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-row="rnd.outfield"]')?.title).toContain('没有带游戏的画面素材'));
    // The dropdown has a tip of its own, what it is set to.
    const filter = screen.getByRole('button', { name: '拍照滤镜' });
    expect([isDisabled(filter), whyOff(filter)]).toEqual([true, expect.stringContaining('没有带游戏的画面素材')]);
    expect(document.querySelector<HTMLElement>('[data-row="rnd.lights"]')!.title).toBe('');
  });

  it('the volume at the card table can be set while it has sounds or music, and not without both', async () => {
    view('behavior');
    const volume = await screen.findByRole<HTMLInputElement>('slider', { name: '牌局音量' });
    expect(volume.disabled).toBe(false);
    fireEvent.click(screen.getByRole('switch', { name: '牌局音效' }));
    await waitFor(() => expect(volume.disabled).toBe(true));
    expect(whyOff(volume)).toBe('请先开启「牌局音效」');
  });

  it('says what in half body holds the rows that do nothing there', async () => {
    await getBridge().settings.save({ 'beh.framing': 'bust', 'rnd.bustWindow': true });
    view('desktop');
    const stay = await screen.findByRole('radiogroup', { name: '活动模式' });
    expect([isDisabled(stay), whyOff(stay)]).toEqual([true, '「展示方式」选「半身」时用不到']);
    cleanup();
    view('render');
    fireEvent.click(await screen.findByRole('button', { name: /^更多/ }));
    const edge = screen.getByRole('radiogroup', { name: '下沿' });
    expect([isDisabled(edge), whyOff(edge)]).toEqual([true, '「立体窗口」打开时用不到']);
  });

  /** Her renderer in this state; `hidden`: by the user, `model`: false for a character without one, `told`: false before agentd
   *  says who is current, `library`: false for one without characters. */
  const drawn = async (state: RuntimeProcess['state'], { hidden = false, model = true, told = true, library = true } = {}) => {
    const now = await getBridge().app.runtime();
    const readers: ((s: RuntimeSnapshot) => void)[] = [];
    const at = (state: RuntimeProcess['state'], hidden: boolean) => ({ ...now, visibility: { hidden }, processes: { ...now.processes, avatar: { ...now.processes.avatar, state } },
      character: { ...now.character, ...((!told || !library) && { current: null }) }, avatar: { ...now.avatar, ground: null, ...(!library && { character: null }) } });
    vi.spyOn(getBridge().app, 'onRuntime').mockImplementation((cb) => (readers.push(cb), cb(at(state, hidden)), () => {}));
    const roster = await getBridge().character.list();
    vi.spyOn(getBridge().character, 'list').mockResolvedValue(library ? roster.map((c) => ({ ...c, active: c.active && told, renderEnabled: model })) : []);
    vi.spyOn(getBridge().avatar, 'setVisible').mockImplementation(async (on) => readers.forEach((cb) => cb(at(on ? 'running' : 'stopped', !on))));
  };

  it.each([
    ['stopped', { hidden: true }, '角色现在不在桌面上，显示出来才能调'],
    ['stopped', { model: false }, '无桌面形象'],
    ['stopped', { library: false }, '当前无可用角色'],
    ['failed', {}, '角色画面未运行，请先点「重启角色画面」'],
  ] as const)('says why her size and standing line cannot be set while her process is %s, %o', async (state, how, why) => {
    await drawn(state, how);
    view('render');
    for (const name of ['角色大小', '地面高度']) {
      const slider = await screen.findByRole('slider', { name });
      await waitFor(() => expect([isDisabled(slider), whyOff(slider)]).toEqual([true, why]));
    }
  });

  const strip = () => screen.queryByRole('status', { name: '桌面角色' });

  it.each(['behavior', 'desktop', 'render'] as const)('says on %s that she is hidden, and 显示角色 brings her back and takes the strip away', async (tab) => {
    await drawn('stopped', { hidden: true });
    const restart = vi.spyOn(getBridge().supervisor, 'restart');
    view(tab);
    await waitFor(() => expect(strip()?.textContent).toContain('角色已隐藏'));
    fireEvent.click(within(strip()!).getByRole('button', { name: '显示角色' }));
    await waitFor(() => expect(strip()).toBeNull());
    expect(restart).not.toHaveBeenCalled();
  });

  it.each([
    [{ hidden: true, model: false }, '无桌面形象'],
    [{ hidden: true, model: false, told: false }, '无桌面形象'],
    [{ library: false }, '当前无可用角色'],
  ])('offers neither 显示角色 nor a restart where nothing can be drawn: %o', async (how, why) => {
    await drawn('stopped', how);
    view('render');
    await waitFor(() => expect(strip()?.textContent).toContain(why));
    expect(within(strip()!).queryByRole('button')).toBeNull();
  });

  it.each(['failed', 'port_in_use', 'backoff'] as const)('offers a restart while her process is %s', async (state) => {
    await drawn(state);
    const restart = vi.spyOn(getBridge().supervisor, 'restart');
    view('render');
    await waitFor(() => expect(strip()?.textContent).toContain('角色画面未运行'));
    fireEvent.click(within(strip()!).getByRole('button', { name: '重启角色画面' }));
    expect(restart).toHaveBeenCalledWith('avatar');
  });

  it('puts every picture effect back to the game\'s look with one button and undoes it, and leaves the other picture settings', async () => {
    const save = vi.spyOn(getBridge().settings, 'save');
    view('render');
    const back = await screen.findByRole('button', { name: '恢复成游戏的样子' });
    expect([isDisabled(back), whyOff(back)]).toEqual([true, '当前均为默认值']);
    for (const name of ['描边', '附加灯光', '自动近景切换']) fireEvent.click(screen.getByRole('switch', { name }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    await waitFor(() => expect((screen.getByRole('slider', { name: '描边粗细' }) as HTMLInputElement).disabled).toBe(true));
    fireEvent.click(back);
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.line': true, 'rnd.lights': true }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('画面效果已恢复成游戏的样子', { action: expect.objectContaining({ label: '撤销' }) }));
    (toast.mock.calls.at(-1)![1] as { action: { onClick: () => void } }).action.onClick();
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.line': false, 'rnd.lights': false }));
  });

  it('undoes the game\'s look with the quality tier it left', async () => {
    const saved = async () => (await getBridge().settings.read()).saved;
    await getBridge().settings.save({ 'rnd.quality': 'low' });
    const before = await saved();
    view('render');
    fireEvent.click(await screen.findByRole('button', { name: '恢复成游戏的样子' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('画面效果已恢复成游戏的样子', expect.anything()));
    expect(await saved()).toMatchObject({ 'rnd.rimShadow': true, 'rnd.quality': 'custom' });
    (toast.mock.calls.at(-1)![1] as { action: { onClick: () => void } }).action.onClick();
    await waitFor(async () => expect(await saved()).toEqual(before));
  });

  it('shows the rows of 舞蹈 and 和角色打牌 while those are off, and takes no change of them', async () => {
    const held = (id: string) => document.getElementById(`set-${id}`)!.getAttribute('aria-disabled');
    const rows = { desktop: ['beh.danceBar'], behavior: ['cardSounds', 'cardMusic', 'cardVolume'] } as const;
    for (const tab of ['desktop', 'behavior'] as const) {
      for (const on of [true, false]) {
        setPlugins({ [pluginKey('dance')]: on, [pluginKey('card_game')]: on });
        await getBridge().settings.save({ [pluginKey('dance')]: on, [pluginKey('card_game')]: on });
        view(tab);
        await waitFor(() => expect(document.getElementById(`set-${rows[tab][0]}`)).not.toBeNull());
        expect(rows[tab].map(held)).toEqual(rows[tab].map(() => (on ? null : 'true')));
        if (!on) expect(document.getElementById(`set-${rows[tab][0]}`)!.title).toMatch(/已关闭，在「功能」开启$/);
        cleanup();
      }
    }
  });

  it('holds the effects a model in the app\'s own style has none of, and says why', async () => {
    const list = await getBridge().character.list();
    vi.spyOn(getBridge().character, 'list').mockResolvedValue(list.map((c) => ({ ...c, origin: { kind: 'model', author: null, version: null, license: {} } })));
    view('render');
    await waitFor(() => expect((screen.getByRole('slider', { name: '高光强度' }) as HTMLInputElement).disabled).toBe(true));
    expect(document.getElementById('set-rnd.highlight')!.outerHTML).toContain('当前模型用的是应用自带的画法，没有这个效果');
    expect((screen.getByRole('switch', { name: '描边' }) as HTMLButtonElement).disabled).toBe(false);
    cleanup();
    view('behavior');
    const held = (name: string) => screen.getByRole('switch', { name }).getAttribute('aria-disabled');
    await waitFor(() => expect(held('风的起伏')).toBe('true'));
    expect([held('脸部的小动作'), held('头发与衣物物理模拟')]).toEqual([null, null]);
  });

  it('undoes 画质总档 with every row the tier wrote, and a row of a tier with the tier it broke', async () => {
    const saved = async () => {
      const all = (await getBridge().settings.read()).saved;
      return Object.fromEntries(Object.entries(all).filter(([id]) => id.startsWith('rnd.')));
    };
    const undo = async (label: string) => {
      await waitFor(() => expect(toast).toHaveBeenCalledWith(`已更改「${label}」`, { action: expect.objectContaining({ label: '撤销' }) }));
      const { onClick } = (toast.mock.calls.at(-1)![1] as { action: { onClick: () => void } }).action;
      toast.mockClear();
      return onClick;
    };
    view('render');
    fireEvent.click(await screen.findByRole('switch', { name: '泛光' }));
    await undo('泛光');
    const mine = await saved();
    expect(mine).toMatchObject({ 'rnd.quality': 'custom', 'rnd.bloom': false });
    fireEvent.click(screen.getByRole('button', { name: '画质总档' }));
    fireEvent.click(await screen.findByRole('option', { name: /^中/ }));
    const back = await undo('画质总档');
    expect(await saved()).toMatchObject({ 'rnd.quality': 'medium', 'rnd.bloom': true, 'rnd.scale': 0.85, 'rnd.shadow': '512' });
    expect(screen.getByRole('switch', { name: '泛光' }).getAttribute('aria-checked')).toBe('true');
    back();
    await undo('画质总档');
    expect(await saved()).toEqual(mine);
  });

  it('takes no change of 显卡忙时降低渲染比例 while 桌面渲染比例 leaves no step under it', async () => {
    view('render');
    const auto = () => screen.findByRole('switch', { name: '显卡忙时降低渲染比例' });
    expect((await auto()).getAttribute('aria-checked')).toBe('false');
    for (const [tier, on, taken] of [[/^中/, 'true', true], [/^轻量/, 'true', false]] as const) {
      fireEvent.click(screen.getByRole('button', { name: '画质总档' }));
      fireEvent.click(await screen.findByRole('option', { name: tier }));
      await waitFor(async () => expect((await auto()).getAttribute('aria-checked')).toBe(on));
      await waitFor(async () => expect((await auto()).getAttribute('aria-disabled')).toBe(taken ? null : 'true'));
    }
    expect(screen.getAllByTitle('「桌面渲染比例」选「50%」时用不到').length).toBeGreaterThan(0);
  });

  it('undoes one row of the tier alone when another row of the tier has changed since, so that change stays', async () => {
    view('render');
    fireEvent.click(await screen.findByRole('switch', { name: '泛光' }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    const undoBloom = (toast.mock.calls.at(-1)![1] as { action: { onClick: () => void } }).action.onClick;
    fireEvent.click(screen.getByRole('switch', { name: '角色粒子特效' }));
    await waitFor(() => expect(screen.getByTestId('ok').textContent).toBe('rnd.particles'));
    // One value changed: its row says so, no notice does.
    expect(toast).toHaveBeenCalledTimes(1);
    undoBloom();
    await waitFor(async () => expect((await getBridge().settings.read()).saved).toMatchObject({ 'rnd.bloom': true, 'rnd.particles': false, 'rnd.quality': 'custom' }));
  });
});

describe('a settings slider', () => {
  const row = { id: 'rnd.sharpen', label: '锐化', kind: 'slider', min: 0, max: 1, step: 0.05, format: 'percent', default: 0, restart: 'avatar' } as SchemaRow;
  const slider = () => screen.getByRole('slider', { name: '锐化' });

  it('sends what still waits when the page is left', async () => {
    fakeClock();
    const send = vi.fn(async () => true);
    render(<RowControl row={row} value={0} onChange={send} />);
    fireEvent.change(slider(), { target: { value: '20' } });
    cleanup();
    expect(send.mock.calls).toEqual([[0.2]]);
    await tick(1000);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
