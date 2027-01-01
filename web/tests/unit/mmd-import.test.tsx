import { act, cleanup, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import { useMmdImport } from '../../src/pages/mmd/useMmdImport';
import { isDisabled, whyOff } from './dom';
import { mountPage } from './mountPage';

vi.mock('../../src/pages/mmd/Shelf', () => import('./shelfStandIn'));

let bridge: AgenticComplexBridge;
const SHELL: MmdShell = { pending: null, onPick: vi.fn(), onImport: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };
const click = (el: Element) => act(async () => void fireEvent.click(el));

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

/** The dance page with 导入 MMD's sheet open. */
async function open() {
  mountPage(() => <MmdPage shell={SHELL} />, undefined, { toasts: true });
  await waitFor(() => expect(screen.getByRole('button', { name: '导入 MMD' }).getAttribute('aria-disabled')).toBeNull());
  await click(screen.getByRole('button', { name: '导入 MMD' }));
  return within(await screen.findByRole('dialog', { name: '导入 MMD' }));
}

it('opens the files it could not use where the user can do something about one, and says what', async () => {
  const sheet = await open();
  const files = within(sheet.getByRole('list', { name: '未使用的文件' }));
  expect(files.getByText('light.vmd').parentElement!.textContent).toContain('暂时用不上');
  expect(files.getByText('stage_old.x').parentElement!.textContent).toContain('PMX');
});

it('imports the bodies ticked with the names, camera, music and vocal chosen, then changes the music of the new dance', async () => {
  const imp = vi.spyOn(bridge.mmd, 'importScan');
  const sheet = await open();
  expect(sheet.getByRole('button', { name: '口型' }).textContent).toContain('在身体动作里');
  await click(sheet.getAllByRole('checkbox')[1]!);
  fireEvent.change(sheet.getByRole('textbox', { name: '舞蹈名称' }), { target: { value: ' サンプル ' } });
  await click(sheet.getByRole('button', { name: '镜头' }));
  await click(within(screen.getByRole('listbox', { name: '镜头' })).getByRole('option', { name: '无' }));
  fireEvent.change(sheet.getByRole('textbox', { name: '音乐偏移' }), { target: { value: '1.25' } });
  // The files suggest an accompaniment with its vocal beside it, which starts where the music did.
  fireEvent.keyDown(sheet.getByRole('spinbutton', { name: '人声音量' }), { key: 'ArrowDown' });
  fireEvent.change(sheet.getByRole('textbox', { name: '人声偏移' }), { target: { value: 'x' } });
  expect(sheet.getByRole('button', { name: '导入' }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.change(sheet.getByRole('textbox', { name: '人声偏移' }), { target: { value: '-0.633' } });
  await click(sheet.getByRole('button', { name: '导入' }));
  expect(imp).toHaveBeenCalledWith({
    token: 'scan_1', songs: [{ song: 0, project: 'サンプル', items: ['A', 'B'].map((dancer, body) => ({ body, title: `サンプル · SampleDancer${dancer}`,
      faces: [], camera: null, stage: 0, audio: 0, bgmStartS: 1.25, vocal: { audio: 1, offsetS: -0.633, volume: 0.95 }, lyrics: { file: 0, offsetS: null } })) }],
  });
  await waitFor(() => expect(document.querySelector('[data-dance="mmd_dance_2"]')).not.toBeNull());

  const set = vi.spyOn(bridge.mmd, 'setMedia');
  await click(await screen.findByRole('button', { name: '更换配套文件' }));
  const dialog = within(screen.getByRole('dialog', { name: '更换配套文件' }));
  fireEvent.change(dialog.getByRole('textbox', { name: '音乐偏移' }), { target: { value: '-0.5' } });
  await click(dialog.getByRole('button', { name: '选择其他人声文件' }));
  expect(dialog.getByRole('button', { name: '人声' }).textContent).toContain('vocal.wav');
  await click(dialog.getByRole('button', { name: '保存' }));
  expect(set).toHaveBeenLastCalledWith('mmd_dance_1', { bgm: { offsetS: -0.5 }, vocal: { file: 'picked_1', offsetS: -0.633, volume: 0.95 } });

  await click(await screen.findByRole('button', { name: '更换配套文件' }));
  const again = within(screen.getByRole('dialog', { name: '更换配套文件' }));
  await click(again.getByRole('checkbox', { name: '人声单独一个文件' }));
  await click(again.getByRole('button', { name: '选择其他音频' }));
  await click(again.getByRole('button', { name: '保存' }));
  expect(set).toHaveBeenLastCalledWith('mmd_dance_1', { bgm: { file: 'picked_2', offsetS: -0.5 }, vocal: null });
  await click(await screen.findByRole('button', { name: '更换配套文件' }));
  const last = within(screen.getByRole('dialog', { name: '更换配套文件' }));
  await click(last.getByRole('checkbox', { name: '人声单独一个文件' }));
  expect(last.getByRole<HTMLInputElement>('textbox', { name: '人声偏移' }).value).toBe('-0.5');
  expect(last.getByRole('button', { name: '保存' }).getAttribute('aria-disabled')).toBe('true'); // no vocal is chosen yet
  await click(last.getByRole('button', { name: '伴奏' }));
  await click(within(screen.getByRole('listbox', { name: '伴奏' })).getByRole('option', { name: '无' }));
  await click(last.getByRole('button', { name: '保存' }));
  expect(set).toHaveBeenLastCalledWith('mmd_dance_1', { bgm: null });

  // Nothing is changed of a dance without music, which would be made again.
  const calls = set.mock.calls.length;
  await click(await screen.findByRole('button', { name: '更换配套文件' }));
  await click(within(screen.getByRole('dialog', { name: '更换配套文件' })).getByRole('button', { name: '保存' }));
  expect(screen.queryByRole('dialog', { name: '更换配套文件' })).toBeNull();
  expect(set).toHaveBeenCalledTimes(calls);
});

it('lyrics picked at the import go with the dance from their own start, and changing or removing them leaves the sound alone', async () => {
  const imp = vi.spyOn(bridge.mmd, 'importScan'), set = vi.spyOn(bridge.mmd, 'setMedia');
  const sheet = await open();
  const shown = (box: typeof sheet) => box.getByRole('button', { name: '歌词' }).textContent;
  expect(shown(sheet)).toContain('サンプルダンス.lrc');
  await click(sheet.getByRole('button', { name: '选择其他歌词' }));
  await waitFor(() => expect(shown(sheet)).toContain('song.lrc'));
  fireEvent.change(sheet.getByRole('textbox', { name: '歌词偏移' }), { target: { value: 'x' } });
  expect(sheet.getByRole('button', { name: '导入' }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.change(sheet.getByRole('textbox', { name: '歌词偏移' }), { target: { value: '0.5' } });
  await click(sheet.getByRole('button', { name: '导入' }));
  expect(imp.mock.calls[0]![0].songs[0]!.items.map((i) => i.lyrics)).toEqual([{ file: 1, offsetS: 0.5 }]);

  const change = async () => {
    await click(await screen.findByRole('button', { name: '更换配套文件' }));
    return within(screen.getByRole('dialog', { name: '更换配套文件' }));
  };
  let dialog = await change();
  expect([shown(dialog), dialog.getByRole<HTMLInputElement>('textbox', { name: '歌词偏移' }).value]).toEqual([expect.stringContaining('song.lrc'), '0.5']);
  await click(dialog.getByRole('button', { name: '选择其他歌词' }));
  await waitFor(() => expect(shown(dialog)).toContain('lyrics.ass'));
  await click(dialog.getByRole('button', { name: '保存' }));
  expect(set).toHaveBeenLastCalledWith('mmd_dance_1', { lyrics: { file: 'picked_1', offsetS: 0.5 } });
  dialog = await change();
  await click(dialog.getByRole('button', { name: '歌词' }));
  await click(within(screen.getByRole('listbox', { name: '歌词' })).getByRole('option', { name: '无' }));
  await click(dialog.getByRole('button', { name: '保存' }));
  expect(set).toHaveBeenLastCalledWith('mmd_dance_1', { lyrics: null });
  await waitFor(() => expect(screen.queryByRole('switch', { name: '显示歌词' })).toBeNull());
});

it('a stage picked at the import is behind the dance, and changing it leaves the sound alone', async () => {
  const imp = vi.spyOn(bridge.mmd, 'importScan'), set = vi.spyOn(bridge.mmd, 'setMedia');
  const sheet = await open();
  const shown = (box: typeof sheet) => box.getByRole('button', { name: '场景' }).textContent;
  expect(shown(sheet)).toContain('サンプルステージ.pmx');
  await click(sheet.getByRole('button', { name: '选择其他场景' }));
  await waitFor(() => expect(shown(sheet)).toContain('hall.pmx'));
  await click(sheet.getByRole('button', { name: '导入' }));
  expect(imp.mock.calls[0]![0].songs[0]!.items.map((i) => i.stage)).toEqual([1]);

  const change = async () => {
    await click(await screen.findByRole('button', { name: '更换配套文件' }));
    return within(screen.getByRole('dialog', { name: '更换配套文件' }));
  };
  // Where one panel takes files or folders only, the key asks which.
  Object.assign(bridge.capabilities, { filesOrFolderPicker: false });
  const pick = vi.spyOn(bridge.mmd, 'pickStage');
  let dialog = await change();
  expect(shown(dialog)).toContain('hall.pmx');
  await click(dialog.getByRole('button', { name: '选择其他场景' }));
  await click(screen.getByRole('menuitem', { name: '选择文件夹' }));
  expect(pick).toHaveBeenCalledWith(true);
  await waitFor(() => expect(shown(dialog)).toContain('stage.pmx'));
  await click(dialog.getByRole('button', { name: '保存' }));
  expect(set).toHaveBeenLastCalledWith('mmd_dance_1', { stage: { file: 'stage_1' } });
  dialog = await change();
  await click(dialog.getByRole('button', { name: '场景' }));
  await click(within(screen.getByRole('listbox', { name: '场景' })).getByRole('option', { name: '无' }));
  await click(dialog.getByRole('button', { name: '保存' }));
  expect(set).toHaveBeenLastCalledWith('mmd_dance_1', { stage: null });
  dialog = await change();
  expect(shown(dialog)).toContain('无');
});

it('a pick without a stage says so over the dialog and changes nothing', async () => {
  vi.spyOn(bridge.mmd, 'pickScanStage').mockResolvedValue({ ok: false, reason: 'no_stage', detail: 'girl.zip' });
  const sheet = await open();
  await click(sheet.getByRole('button', { name: '选择其他场景' }));
  expect(await screen.findByText(/^这里没有场景模型/)).toBeTruthy();
  expect(sheet.getByRole('button', { name: '场景' }).textContent).toContain('サンプルステージ.pmx');
});

it('a scan that answers after 取消 or after the page is gone opens nothing and is dropped', async () => {
  const drop = vi.spyOn(bridge.mmd, 'dropScan');
  const real = bridge.mmd.scan.bind(bridge.mmd);
  for (const end of ['cancel', 'unmount'] as const) {
    let answer!: () => void;
    vi.spyOn(bridge.mmd, 'scan').mockImplementation(async (o) => {
      await new Promise<void>((done) => (answer = done));
      return real(o);
    });
    const hook = renderHook(() => useMmdImport(() => {}));
    act(() => hook.result.current.scan({ folder: false }));
    if (end === 'cancel') act(() => hook.result.current.cancel());
    else hook.unmount();
    await act(async () => answer());
    expect(hook.result.current.pending).toBeNull();
    expect(drop).toHaveBeenCalledTimes(end === 'cancel' ? 1 : 2);
  }
});

it.each(['取消', 'leaving the page'])('the files a scan unpacked are discarded on %s', async (end) => {
  const drop = vi.spyOn(bridge.mmd, 'dropScan');
  const sheet = await open();
  if (end === '取消') await click(sheet.getByRole('button', { name: '取消' }));
  else cleanup();
  expect(drop).toHaveBeenCalledWith('scan_1');
});

it('a dance imported with a warning counts it', async () => {
  const dance = { id: 'mmd_dance_1', title: '示例舞蹈', durationS: 8, hasBgm: false, format: 'vmd', warnings: ['vmd_tail'] };
  vi.spyOn(bridge.mmd, 'importScan').mockResolvedValue({ ok: true, actions: [dance], failed: [], left: 0 });
  const hook = renderHook(() => useMmdImport(() => {}));
  await act(async () => hook.result.current.confirm(PLAN, null));
  expect(hook.result.current.note).toEqual({ ok: true, text: '已导入「示例舞蹈」，有 1 条提示', missed: [] });
});

it('dances whose stage does not read come without it, by name and with the tool\'s own words', async () => {
  const dances = ['A', 'B', 'C', 'D', 'E'].map((title) => ({ id: `mmd_${title}`, title, durationS: 8, hasBgm: false, format: 'vmd', warnings: [], ...(title !== 'E' && { stageError: 'unsupported_model:pmx_version:1.0' }) }));
  vi.spyOn(bridge.mmd, 'importScan').mockResolvedValue({ ok: true, actions: dances, failed: [], left: 0 });
  const hook = renderHook(() => useMmdImport(() => {}));
  await act(async () => hook.result.current.confirm(PLAN, null));
  expect(hook.result.current.note).toEqual({ ok: true, text: '已导入 5 支舞蹈。「A」「B」「C」…的场景读不出来，没有导入场景', missed: [{ text: '', raw: 'unsupported_model:pmx_version:1.0' }] });
});

it('the pictures a stage goes without are counted and named, at an import and at a change', async () => {
  const stageLeftOut = ['missing_texture:tex\\floor.png', 'missing_texture:tex\\wall.png', 'image_format:sky.dds'];
  const dance = (title: string) => ({ id: `mmd_${title}`, title, durationS: 8, hasBgm: false, format: 'vmd', warnings: [], stageLeftOut });
  vi.spyOn(bridge.mmd, 'importScan').mockResolvedValue({ ok: true, actions: [dance('A'), dance('B')], failed: [], left: 0 });
  vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue({ ok: true, action: dance('A') });
  const pictures = '缺少的贴图：tex\\floor.png、tex\\wall.png\n读不出的贴图：sky.dds';
  const hook = renderHook(() => useMmdImport(() => {}));
  await act(async () => hook.result.current.confirm(PLAN, null));
  expect(hook.result.current.note).toEqual({ ok: true, text: '已导入「A」「B」。「A」「B」的场景有 3 张贴图缺少或读不出来，用到的地方显示纯色', missed: [], pictures });
  await act(async () => void hook.result.current.setMedia('mmd_A', { stage: { file: 'stage_1' } }));
  expect(hook.result.current.note).toEqual({ ok: true, text: '已保存「A」的配套文件。「A」的场景有 3 张贴图缺少或读不出来，用到的地方显示纯色', pictures });
});

it('names the fonts the lyrics go without, after an import and a change of the files', async () => {
  const dance = (title: string, fontsMissing: string[]) => ({ id: `mmd_${title}`, title, durationS: 8, hasBgm: false, format: 'vmd', warnings: [], fontsMissing });
  vi.spyOn(bridge.mmd, 'importScan').mockResolvedValue({ ok: true, actions: [dance('A', ['甲体', '乙体']), dance('B', [])], failed: [], left: 0 });
  vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue({ ok: true, action: dance('A', ['甲体']) });
  const hook = renderHook(() => useMmdImport(() => {}));
  await act(async () => hook.result.current.confirm(PLAN, null));
  expect(hook.result.current.note?.text).toBe('已导入「A」「B」。「A」的歌词用到的字体找不到，改用应用自己的字体：甲体 / 乙体');
  await act(async () => void hook.result.current.setMedia('mmd_A', { lyrics: { file: 'lyrics_1' } }));
  expect(hook.result.current.note?.text).toBe('已保存「A」的配套文件。「A」的歌词用到的字体找不到，改用应用自己的字体：甲体');
});

const PLAN = { token: 'scan_1', songs: [{ song: 0, items: [{ body: 0, title: '示例舞蹈', faces: [], camera: null, stage: null, audio: null, bgmStartS: null, vocal: null, lyrics: null }], project: '示例舞蹈' }] };

it('a folder of songs imports every song ticked, each as it was edited, and one whose choices do not hold is named', async () => {
  const real = bridge.mmd.scan.bind(bridge.mmd);
  vi.spyOn(bridge.mmd, 'scan').mockImplementation(() => real({ folder: true }));
  const imp = vi.spyOn(bridge.mmd, 'importScan');
  const sheet = await open();
  const songs = within(sheet.getByRole('list', { name: '舞蹈' }));
  expect(songs.getByRole<HTMLInputElement>('checkbox', { name: 'サンプルソング 2' }).disabled).toBe(true); // longer than a motion may be
  await click(sheet.getByRole('checkbox', { name: '全选' }));
  expect(sheet.getByRole('button', { name: '导入 0 支' }).getAttribute('aria-disabled')).toBe('true');
  await click(songs.getByRole('checkbox', { name: 'サンプルソング 3' }));
  await click(songs.getByRole('checkbox', { name: 'サンプルソング 5' }));
  await click(songs.getByRole('button', { name: /サンプルソング 5/ }));
  expect(sheet.getByRole('button', { name: '口型' }).textContent).toBe('口型无');
  const title = sheet.getByRole('textbox', { name: '舞蹈名称' });
  fireEvent.change(title, { target: { value: ' ' } });
  const key = sheet.getByRole('button', { name: '导入 2 支' });
  expect(key.getAttribute('aria-disabled')).toBe('true');
  expect(key.closest('[title]')?.getAttribute('title') ?? document.getElementById(key.getAttribute('aria-describedby') ?? '')?.textContent).toBe('「サンプルソング 5」：名称须为 1–64 个字符');
  fireEvent.change(title, { target: { value: 'five' } });
  await click(key);
  expect(imp.mock.calls[0]![0].songs.map((s) => [s.song, s.items.map((i) => [i.body, i.title, i.audio])])).toEqual([
    [2, [[0, 'サンプルソング 3', 0]]], [4, [[0, 'five', 0]]]]);
  await waitFor(async () => expect((await bridge.dances.get()).lists.some((l) => l.name === 'サンプル曲集')).toBe(true));
});

it('the dances of a folder go into a list of its name, the one there is when it was imported before, and into none when unticked', async () => {
  const real = bridge.mmd.scan.bind(bridge.mmd);
  vi.spyOn(bridge.mmd, 'scan').mockImplementation(() => real({ folder: true }));
  const { lists: before } = await bridge.dances.get();
  const made = async () => (await bridge.dances.get()).lists.filter((l) => !before.some((b) => b.id === l.id)).map((l) => [l.name, l.items]);
  const sheet = await open();
  const pick = async (from: typeof sheet, song: string) => {
    await click(from.getByRole('checkbox', { name: '全选' }));
    await click(from.getByRole('checkbox', { name: song }));
  };
  const again = async () => {
    await waitFor(() => expect(screen.getByRole('button', { name: '导入 MMD' }).getAttribute('aria-disabled')).toBeNull());
    await click(screen.getByRole('button', { name: '导入 MMD' }));
    return within(await screen.findByRole('dialog', { name: '导入 MMD' }));
  };
  await pick(sheet, 'サンプルソング 3');
  await click(sheet.getByRole('button', { name: '导入 1 支' }));
  await waitFor(async () => expect(await made()).toEqual([['サンプル曲集', ['mmd_dance_1']]]));
  const second = await again();
  await pick(second, 'サンプルソング 5');
  await click(second.getByRole('button', { name: '导入 1 支' }));
  await waitFor(async () => expect(await made()).toEqual([['サンプル曲集', ['mmd_dance_1', 'mmd_dance_2']]]));
  const third = await again();
  await pick(third, 'サンプルソング 4');
  await click(third.getByRole('checkbox', { name: '加入列表「サンプル曲集」' }));
  await click(third.getByRole('button', { name: '导入 1 支' }));
  await waitFor(async () => expect((await bridge.mmd.list() as { entries: { id: string }[] }).entries.some((e) => e.id === 'mmd_dance_3')).toBe(true));
  expect(await made()).toEqual([['サンプル曲集', ['mmd_dance_1', 'mmd_dance_2']]]);
});

it('says what the offset and the vocal of a dance without music wait for', async () => {
  const sheet = await open();
  await click(sheet.getByRole('button', { name: '伴奏' }));
  await click(within(screen.getByRole('listbox', { name: '伴奏' })).getByRole('option', { name: '无' }));
  for (const held of [sheet.getByRole('textbox', { name: '音乐偏移' }), sheet.getByRole('checkbox', { name: '人声单独一个文件' })])
    expect([isDisabled(held), whyOff(held)]).toEqual([true, '请先选择「音频」']);
});

it('a folder with one song offers its list once two of its dancers are ticked', async () => {
  const real = bridge.mmd.scan.bind(bridge.mmd);
  vi.spyOn(bridge.mmd, 'scan').mockImplementation(async () => {
    const scan = await real({ folder: false });
    return scan.ok ? { ...scan, folder: '双人舞' } : scan;
  });
  const sheet = await open();
  const box = () => sheet.queryByRole('checkbox', { name: '加入列表「双人舞」' });
  const dancers = sheet.getAllByRole<HTMLInputElement>('checkbox').filter((c) => c !== box());
  for (const d of dancers.slice(0, 2)) if (!d.checked) await click(d);
  expect(box()).not.toBeNull();
  await click(dancers[1]!);
  expect(box()).toBeNull();
});

it('each dancer keeps the faces and the start of her own, and a camera chosen for one goes to all who had the same', async () => {
  const real = bridge.mmd.scan.bind(bridge.mmd);
  vi.spyOn(bridge.mmd, 'scan').mockImplementation(async (o) => {
    const scan = await real(o);
    if (!scan.ok) return scan;
    const song = scan.scan.songs[0]!;
    const faces = ['A lip.vmd', 'A eyes.vmd', 'B lip.vmd'].map((name) => ({ path: `/${name}`, name, durationS: 220, morphs: 3 }));
    const media = song.suggested.media.map((m, i) => ({ ...m, face: i * 2, bgmStartS: i }));
    return { ...scan, scan: { ...scan.scan, songs: [{ ...song, faces, suggested: { body: 0, media } }] } };
  });
  const imp = vi.spyOn(bridge.mmd, 'importScan');
  const sheet = await open();
  const pick = async (box: string, option: string) => {
    await click(sheet.getByRole('button', { name: box }));
    await click(within(screen.getByRole('listbox', { name: box })).getByRole('option', { name: option }));
  };
  expect(sheet.queryByRole('button', { name: '舞者' })).toBeNull();
  await click(sheet.getByRole('checkbox', { name: /SampleDancerB/ }));
  await click(sheet.getByRole('checkbox', { name: 'A eyes.vmd' }));
  await pick('镜头', '无');
  await pick('舞者', 'SampleDancerB');
  expect(['A lip.vmd', 'A eyes.vmd', 'B lip.vmd'].map((name) => sheet.getByRole<HTMLInputElement>('checkbox', { name }).checked)).toEqual([false, false, true]);
  fireEvent.change(sheet.getByRole('textbox', { name: '音乐偏移' }), { target: { value: '2.5' } });
  await click(sheet.getByRole('button', { name: '导入' }));
  expect(imp.mock.calls[0]![0].songs[0]!.items.map((i) => [i.faces, i.camera, i.audio, i.bgmStartS])).toEqual([[[0, 1], null, 0, 0], [[2], null, 0, 2.5]]);
});

it.each([[1, 1], [1, 2]])('changes the vocal of the other dancer too only where she has the same file (%i and %i)', async (...vocals) => {
  const real = bridge.mmd.scan.bind(bridge.mmd);
  vi.spyOn(bridge.mmd, 'scan').mockImplementation(async (o) => {
    const scan = await real(o);
    if (!scan.ok) return scan;
    const song = scan.scan.songs[0]!;
    const media = song.suggested.media.map((m, i) => ({ ...m, vocal: vocals[i]! }));
    return { ...scan, scan: { ...scan.scan, songs: [{ ...song, audio: [...song.audio, { path: '/b.wav', name: 'b.wav' }], suggested: { body: 0, media } }] } };
  });
  const imp = vi.spyOn(bridge.mmd, 'importScan');
  const sheet = await open();
  await click(sheet.getByRole('checkbox', { name: /SampleDancerB/ }));
  fireEvent.keyDown(sheet.getByRole('spinbutton', { name: '人声音量' }), { key: 'ArrowDown' });
  fireEvent.change(sheet.getByRole('textbox', { name: '人声偏移' }), { target: { value: '2' } });
  await click(sheet.getByRole('button', { name: '人声' }));
  await click(within(screen.getByRole('listbox', { name: '人声' })).getByRole('option', { name: 'サンプルダンス_inst.wav' }));
  await click(sheet.getByRole('button', { name: '导入' }));
  const changed = { audio: 0, offsetS: 2, volume: 0.95 };
  expect(imp.mock.calls[0]![0].songs[0]!.items.map((i) => i.vocal)).toEqual([changed, vocals[1] === 1 ? changed : { audio: 2, offsetS: -0.633, volume: 1 }]);
});

it('a vocal taken from one dancer stays with another who has her own', async () => {
  const real = bridge.mmd.scan.bind(bridge.mmd);
  vi.spyOn(bridge.mmd, 'scan').mockImplementation(async (o) => {
    const scan = await real(o);
    if (!scan.ok) return scan;
    const song = scan.scan.songs[0]!;
    return { ...scan, scan: { ...scan.scan, songs: [{ ...song, suggested: { body: 0, media: song.suggested.media.map((m, i) => ({ ...m, vocal: i })) } }] } };
  });
  const imp = vi.spyOn(bridge.mmd, 'importScan');
  const sheet = await open();
  await click(sheet.getByRole('checkbox', { name: /SampleDancerB/ }));
  await click(sheet.getByRole('checkbox', { name: '人声单独一个文件' }));
  await click(sheet.getByRole('button', { name: '导入' }));
  expect(imp.mock.calls[0]![0].songs[0]!.items.map((i) => i.vocal?.audio)).toEqual([undefined, 1]);
});

it('says of an import which dances did not come, once for each reason, with the tool\'s own words', async () => {
  vi.spyOn(bridge.mmd, 'importScan').mockResolvedValue({ ok: true, left: 4, actions: ['a', 'b', 'c', 'd'].map((title) => ({ id: title, title, durationS: 8, hasBgm: false, format: 'vmd', warnings: [] })),
    failed: [{ title: 'x', reason: 'music_unreadable', detail: 'music_unreadable: x.mp3: ExtAudioFileOpenURL failed' }, { title: 'y', reason: 'too_long', detail: '' }, { title: 'z', reason: 'too_long', detail: '' }] });
  const hook = renderHook(() => useMmdImport(() => {}));
  await act(async () => hook.result.current.confirm(PLAN, null));
  expect(hook.result.current.note).toEqual({ ok: false, text: '已导入 4 支舞蹈，3 支没有导入，已停止，剩下 4 支没有导入', missed: [
    { text: '「x」：音乐打不开，文件可能已损坏，请换一个文件，或选「无」先导入动作', raw: 'x.mp3: ExtAudioFileOpenURL failed' },
    { text: '「y」「z」：动作时长超过 360 秒上限，请换一个更短的动作', raw: undefined }] });
});
