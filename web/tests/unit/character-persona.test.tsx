import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { MOTIONS } from '../../src/mock/character';
import type { MockRoute } from '../../src/mock/types';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { pageProps } from './operatorPage';

const noop = () => {};

const props: OperatorProps = {
  ...pageProps,
  roster: [{ id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: [] }],
  current: 'si',
  sw: { state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop },
  offline: false,
  backoff: null,
  onRestart: noop,
  actions: MOTIONS,
  motionsError: null,
  onRetryMotions: noop,
  charState: null,
  toast: noop,
  pane: 'persona',
};

const DEFAULTS = {
  user_title: '管理员',
  identity: '示例工业公司的外勤人员。',
  personality: '温和、认真。',
  relationship: '把你当作可靠的同事。',
  tone_rules: ['日常一到两句。', '不写动作旁白。'],
  catchphrases: [{ phrase: '嗯！', when: '同意的时候。' }],
};

/** agentd's binding for si: `overrides` as saved; a PUT replaces them whole and answers the effective binding. */
function binding(overrides: Record<string, unknown>, defaults: object = DEFAULTS): MockRoute[] {
  let saved = overrides;
  const body = () => ({
    character_id: 'si',
    revision: 1,
    voice: null,
    motion: { driver: 'game', source: 'global' },
    persona: { overrides: saved, defaults, source: Object.keys(saved).length ? 'user' : 'package' },
  });
  return [
    { method: 'GET', path: '/characters/:character_id/binding', handler: () => ({ status: 200, body: body() }) },
    {
      method: 'PUT',
      path: '/characters/:character_id/binding',
      handler: ({ body: b }) => {
        saved = (b as { persona: { overrides: Record<string, unknown> } | null }).persona?.overrides ?? {};
        return { status: 200, body: body() };
      },
    },
  ];
}

async function open(overrides: Record<string, unknown> = {}, over: Partial<OperatorProps> = {}, defaults?: object) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: binding(overrides, defaults) });
  vi.spyOn(window.agenticComplex.agentd, 'request');
  render(
    <QueryClientProvider client={createQueryClient()}>
      <Operator {...props} {...over} />
    </QueryClientProvider>,
  );
  if ((over.pane ?? props.pane) === 'persona') await waitFor(() => expect(row('user_title')).toBeTruthy());
}

const puts = () =>
  vi.mocked(window.agenticComplex!.agentd.request).mock.calls.filter(([m, p]) => m === 'PUT' && String(p) === '/characters/si/binding').map(([, , b]) => b);
const row = (title: string) => document.querySelector(`[data-row="persona.${title}"]`) as HTMLElement;
const edit = async (el: HTMLElement, value: string) => {
  await act(async () => {
    fireEvent.change(el, { target: { value } });
    fireEvent.blur(el);
  });
};
/** Opens a field's editor by pressing its value and returns its text box. */
const opened = async (label: string) => {
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: `编辑「${label}」` })));
  return screen.getByRole('textbox', { name: label });
};
/** Opens the ··· menu of a field (its row key) or of a catchphrase (its capsule). */
const more = async (el: HTMLElement) => {
  await act(async () => void fireEvent.click(within(el).getByRole('button', { name: '更多' })));
};
/** Picks 恢复角色包原文 in a field's ··· menu. */
const restore = async (key: string) => {
  await more(row(key));
  await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '恢复角色包原文' })));
};
/** The catchphrase capsules, without 添加口头禅. */
const capsules = () => [...row('catchphrases').querySelectorAll<HTMLElement>('[data-stub="PhraseRow"]:not([data-add])')];
const phrases = () => capsules().map((c) => c.querySelector('b')?.textContent);

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('角色 › 设定', () => {
  it('saves a changed row on leaving it, with the overrides already saved', async () => {
    await open({ identity: '自设的身份。' });
    await edit(await opened('对你的称呼'), '前辈');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { identity: '自设的身份。', user_title: '前辈' } } }]));
  });

  it('marks an overridden field 已改, and 恢复角色包原文 in its ··· sends the overrides without it', async () => {
    await open({ identity: '自设的身份。', personality: '急躁。' });
    expect(row('personality').querySelector('[data-value]')?.textContent).toBe('急躁。');
    expect(within(row('personality')).getByText('已改')).toBeTruthy();
    await restore('personality');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { identity: '自设的身份。' } } }]));
    await waitFor(() => expect(row('personality').querySelector('[data-value]')?.textContent).toBe('温和、认真。'));
  });

  it('clears the whole override when the last overridden field goes back to the package text', async () => {
    await open({ personality: '急躁。' });
    await restore('personality');
    await waitFor(() => expect(puts()).toEqual([{ persona: null }]));
  });

  it('refuses an empty row and keeps what is saved', async () => {
    await open();
    await edit(await opened('与你的关系'), '  ');
    expect(puts()).toEqual([]);
    expect(within(row('relationship')).getByText('不能为空')).toBeTruthy();
  });

  it('shows words to click where a field is blank, and closes it again when left blank', async () => {
    await open({ relationship: '' });
    expect(row('relationship').textContent).toContain('还没写，点这里写');
    await edit(await opened('与你的关系'), '');
    expect(within(row('relationship')).queryByRole('textbox')).toBeNull();
    expect(puts()).toEqual([]);
  });

  it('lists 口头禅 as capsules under the fields and saves the whole list after a phrase changes, is added or is removed', async () => {
    await open();
    expect(capsules().map((c) => [...c.children].slice(0, 2).map((x) => x.textContent))).toEqual([['嗯！', '同意的时候。']]);
    await more(capsules()[0]!);
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '编辑' })));
    await edit(screen.getByRole('textbox', { name: '口头禅 1' }), '好！');
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: { overrides: { catchphrases: [{ phrase: '好！', when: '同意的时候。' }] } } }));
    await act(async () => void fireEvent.click(within(row('catchphrases')).getByRole('button', { name: '＋ 添加口头禅' })));
    const phrase = screen.getByRole('textbox', { name: '口头禅 2' });
    const when = screen.getByRole('textbox', { name: '口头禅 2 使用场景' });
    // Moving from the phrase to its time keeps it open and saves nothing yet.
    await act(async () => {
      fireEvent.change(phrase, { target: { value: '前辈' } });
      fireEvent.blur(phrase, { relatedTarget: when });
    });
    expect(puts()).toHaveLength(1);
    await edit(when, '他答应以后。');
    await waitFor(() =>
      expect(puts().at(-1)).toEqual({ persona: { overrides: { catchphrases: [{ phrase: '好！', when: '同意的时候。' }, { phrase: '前辈', when: '他答应以后。' }] } } }),
    );
    await more(capsules()[0]!);
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '删除口头禅 1' })));
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: { overrides: { catchphrases: [{ phrase: '前辈', when: '他答应以后。' }] } } }));
  });

  it('shows each character\'s own 口头禅 when switching back and forth between two with the same overrides', async () => {
    const said: Record<string, string> = { si: '嗯！', jia: '走吧。' };
    const routes: MockRoute[] = [
      {
        method: 'GET',
        path: '/characters/:character_id/binding',
        handler: ({ params }) => ({
          status: 200,
          body: {
            character_id: params.character_id,
            revision: 1,
            voice: null,
            motion: { driver: 'game', source: 'global' },
            persona: { overrides: {}, defaults: { ...DEFAULTS, catchphrases: [{ phrase: said[params.character_id!], when: '' }] }, source: 'package' },
          },
        }),
      },
    ];
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
    const roster = [...props.roster, { id: 'jia', name: '示例甲', en: 'JIA', active: false, voice: true, appearances: [] }];
    const qc = createQueryClient();
    const view = (current: string) => (
      <QueryClientProvider client={qc}>
        <Operator {...props} roster={roster} current={current} />
      </QueryClientProvider>
    );
    const { rerender } = render(view('si'));
    await waitFor(() => expect(phrases()).toEqual(['嗯！']));
    rerender(view('jia'));
    await waitFor(() => expect(phrases()).toEqual(['走吧。']));
    rerender(view('si'));
    await waitFor(() => expect(phrases()).toEqual(['嗯！']));
  });

  it('keeps a field open with the typed text when its save fails', async () => {
    const toast = vi.fn();
    window.agenticComplex = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [binding({})[0]!, { method: 'PUT', path: '/characters/:character_id/binding', handler: () => ({ status: 503, body: { error: 'unavailable' } }) }],
    });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Operator {...props} toast={toast} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(row('identity')).toBeTruthy());
    await edit(await opened('身份'), '新的身份。');
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^保存设定失败：/), { severity: 'danger' }));
    expect(screen.getByRole('textbox', { name: '身份' })).toHaveProperty('value', '新的身份。');
  });

  it('keeps a field saved while an earlier field\'s save is still on its way', async () => {
    const [get, put] = binding({});
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    let n = 0;
    window.agenticComplex = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [get!, { ...put!, handler: async (req) => (n++ === 0 ? (await held, put!.handler(req)) : put!.handler(req)) }],
    });
    vi.spyOn(window.agenticComplex.agentd, 'request');
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Operator {...props} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(row('identity')).toBeTruthy());
    await edit(await opened('身份'), '新的身份。');
    await edit(await opened('对你的称呼'), '前辈');
    await act(async () => release());
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: { overrides: { identity: '新的身份。', user_title: '前辈' } } }));
    await waitFor(() => expect(row('identity').querySelector('[data-value]')?.textContent).toBe('新的身份。'));
  });

  it('reopens a changed 口头禅 with what was typed when its save fails', async () => {
    const toast = vi.fn();
    window.agenticComplex = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [binding({})[0]!, { method: 'PUT', path: '/characters/:character_id/binding', handler: () => ({ status: 503, body: { error: 'unavailable' } }) }],
    });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Operator {...props} toast={toast} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(capsules()).toHaveLength(1));
    await more(capsules()[0]!);
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '编辑' })));
    await edit(screen.getByRole('textbox', { name: '口头禅 1' }), '好！');
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^保存设定失败：/), { severity: 'danger' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: '口头禅 1' })).toHaveProperty('value', '好！'));
  });

  it('keeps a 口头禅 being typed when an earlier save of the list fails meanwhile', async () => {
    const toast = vi.fn();
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    window.agenticComplex = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [
        binding({})[0]!,
        { method: 'PUT', path: '/characters/:character_id/binding', handler: async () => (await held, { status: 503, body: { error: 'unavailable' } }) },
      ],
    });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Operator {...props} toast={toast} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(capsules()).toHaveLength(1));
    await more(capsules()[0]!);
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '编辑' })));
    await edit(screen.getByRole('textbox', { name: '口头禅 1' }), '好！');
    await act(async () => void fireEvent.click(within(row('catchphrases')).getByRole('button', { name: '＋ 添加口头禅' })));
    await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '口头禅 2' }), { target: { value: '新的一句' } }));
    await act(async () => release());
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^保存设定失败：/), { severity: 'danger' }));
    expect(screen.getByRole('textbox', { name: '口头禅 2' })).toHaveProperty('value', '新的一句');
    expect(screen.queryByRole('textbox', { name: '口头禅 1' })).toBeNull();
  });
});

it('edits the card of a character made from a model, which names no 对你的称呼', async () => {
  // model_tool.py CARD's editable fields.
  await open({}, {}, { identity: '', personality: '', relationship: '', tone_rules: [], catchphrases: [] });
  await edit(await opened('对你的称呼'), '老师');
  expect(puts()).toEqual([{ persona: { overrides: { user_title: '老师' } } }]);
});
