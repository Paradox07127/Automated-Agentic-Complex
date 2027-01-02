import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { useRoster } from '../../src/data/roster';
import type { MockRoute } from '../../src/mock/types';
import { PersonaPane } from '../../src/pages/character/PersonaPane';
import type { Toast } from '../../src/shell/feedback';
import { toast as pushToast, ToastHost } from '../../src/shell/toast';

const DEFAULTS = {
  name: '祀',
  identity: '示例工业公司的外勤人员。',
  personality: '温和、认真。',
  relationship: '把你当作可靠的同事。',
  tone_rules: ['日常一到两句。', '不写动作旁白。'],
  catchphrases: [{ phrase: '嗯！', when: '同意的时候。' }],
  temper: { energy: 0.05, joy: 1.2, hurt: 1.25, recover: 1, outward: 1, reactions: { pat: 'sulky' }, likes: { walk: 1.35 } },
};

/** agentd's binding for si: `overrides` as saved; a PUT replaces them whole and answers the effective binding. */
function binding(overrides: Record<string, unknown>, defaults: object = DEFAULTS, user_title: object = { text: '管理员', fact_id: null }): MockRoute[] {
  let saved = overrides;
  const body = () => ({
    character_id: 'si',
    revision: 1,
    voice: null,
    motion: { driver: 'game', source: 'global' },
    persona: { overrides: saved, defaults, source: Object.keys(saved).length ? 'user' : 'package', user_title },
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

let client: ReturnType<typeof createQueryClient>;
const Roster = () => (useRoster(), null);

async function show(routes: MockRoute[], toast: Toast = () => {}) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  vi.spyOn(window.agenticComplex.agentd, 'request');
  client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <PersonaPane character="si" toast={toast} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(row('identity')).toBeTruthy());
}
const open = (overrides: Record<string, unknown> = {}, defaults?: object) => show(binding(overrides, defaults));
/** The pane whose saves fail, once `held` lets them answer. */
const openFailing = async (held: Promise<void> = Promise.resolve()) => {
  const toast = vi.fn();
  await show([binding({})[0]!, { method: 'PUT', path: '/characters/:character_id/binding', handler: async () => (await held, { status: 503, body: { error: 'unavailable' } }) }], toast);
  return () => waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^保存设定失败：/), { severity: 'danger', about: [expect.stringMatching(/^persona:si/)] }));
};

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
/** Opens the ··· menu of a field (its row key) or of a catchphrase (its row). */
const more = async (el: HTMLElement) => {
  await act(async () => void fireEvent.click(within(el).getByRole('button', { name: /更多操作$/ })));
};
/** Picks 恢复角色包原文 in a field's ··· menu. */
const restore = async (key: string) => {
  await more(row(key));
  await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '恢复角色包原文' })));
};
/** The catchphrases' rows. */
const lines = () => [...row('catchphrases').querySelectorAll<HTMLElement>('[data-phrase]')];
const phrases = () => lines().map((c) => c.querySelector('span[title]')?.textContent);

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('角色 › 设定', () => {
  it('the notice of failed saves goes once all of them are saved, not when another field is', async () => {
    const routes = binding({});
    let down = true;
    await show([routes[0]!, { ...routes[1]!, handler: (r) => (down ? { status: 503, body: { error: 'unavailable' } } : routes[1]!.handler(r)) }], pushToast);
    render(<ToastHost />);
    const again = async (label: string, value: string) => edit(screen.queryByRole('textbox', { name: label }) ?? (await opened(label)), value);
    const notice = () => screen.queryByText(/^保存设定失败：/);
    await edit(await opened('性格'), '急躁。');
    await waitFor(() => expect(notice()).not.toBeNull());
    await edit(await opened('身份'), '新的身份。');
    down = false;
    await again('身份', '新的身份。');
    await waitFor(() => expect(row('identity').querySelector('[data-value]')?.textContent).toBe('新的身份。'));
    expect(notice()).not.toBeNull();
    await again('性格', '急躁。');
    await waitFor(() => expect(notice()).toBeNull());
  });

  it('saves a changed row on leaving it, with the overrides already saved', async () => {
    await open({ identity: '自设的身份。' });
    await edit(await opened('性格'), '急躁。');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { identity: '自设的身份。', personality: '急躁。' } } }]));
  });

  it('marks an overridden field 已改, and 恢复角色包原文 in its ··· sends the overrides without it', async () => {
    await open({ identity: '自设的身份。', personality: '急躁。' });
    expect(row('personality').querySelector('[data-value]')?.textContent).toBe('急躁。');
    expect(within(row('personality')).getByText('已改')).toBeTruthy();
    await restore('personality');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { identity: '自设的身份。' } } }]));
    await waitFor(() => expect(row('personality').querySelector('[data-value]')?.textContent).toBe('温和、认真。'));
    await restore('identity');
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: null }));
  });

  it('saves her new name on Enter and reads the character list again, as a change of another field does not', async () => {
    await open();
    const list = vi.spyOn(window.agenticComplex!.character, 'list');
    render(<QueryClientProvider client={client}><Roster /></QueryClientProvider>);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    await edit(await opened('性格'), '急躁。');
    await waitFor(() => expect(puts()).toHaveLength(1));
    const box = await opened('名字');
    box.focus();
    await act(async () => {
      fireEvent.change(box, { target: { value: ' 小祀 ' } });
      fireEvent.keyDown(box, { key: 'Enter' });
    });
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: { overrides: { personality: '急躁。', name: '小祀' } } }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await restore('name');
    await waitFor(() => expect(row('name').querySelector('[data-value]')?.textContent).toBe('祀'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
  });

  it('lists 口头禅 under the fields and saves the whole list after a phrase changes, is added or is removed', async () => {
    await open();
    expect(lines().map((c) => [c.querySelector('span[title]'), c.querySelector('small')].map((x) => x?.textContent))).toEqual([['嗯！', '同意的时候。']]);
    await more(lines()[0]!);
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '编辑' })));
    await edit(screen.getByRole('textbox', { name: '口头禅 1' }), '好！');
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: { overrides: { catchphrases: [{ phrase: '好！', when: '同意的时候。' }] } } }));
    await act(async () => void fireEvent.click(within(row('catchphrases')).getByRole('button', { name: '添加口头禅' })));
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
    await more(lines()[0]!);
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
            persona: { overrides: {}, defaults: { ...DEFAULTS, catchphrases: [{ phrase: said[params.character_id!], when: '' }] }, source: 'package', user_title: { text: '管理员', fact_id: null } },
          },
        }),
      },
    ];
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
    const qc = createQueryClient();
    const view = (current: string) => (
      <QueryClientProvider client={qc}>
        <PersonaPane character={current} toast={() => {}} />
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
    const failed = await openFailing();
    await edit(await opened('身份'), '新的身份。');
    await failed();
    expect(screen.getByRole('textbox', { name: '身份' })).toHaveProperty('value', '新的身份。');
  });

  it('gives back the typed text of a field left for another before its save failed', async () => {
    let release = () => {};
    const failed = await openFailing(new Promise<void>((r) => (release = r)));
    await edit(await opened('身份'), '新的身份。');
    await opened('性格');
    await act(async () => release());
    await failed();
    expect(await opened('身份')).toHaveProperty('value', '新的身份。');
  });

  it('drops the text of a refused save once the field is restored to her package', async () => {
    let refuse = true;
    const [get, put] = binding({ identity: '自设的身份。' });
    await show([get!, { ...put!, handler: (r) => (refuse ? { status: 503, body: { error: 'unavailable' } } : put!.handler(r)) }]);
    const box = await opened('身份');
    await edit(box, '新的身份。');
    await waitFor(() => expect(box).toHaveProperty('disabled', false));
    refuse = false;
    await opened('性格');
    await restore('identity');
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: null }));
    expect(await opened('身份')).toHaveProperty('value', DEFAULTS.identity);
  });

  it('saves nothing when a field whose text ends in a blank line is opened and left', async () => {
    await open({}, { ...DEFAULTS, identity: `${DEFAULTS.identity}\n` });
    const box = await opened('身份');
    await act(async () => void fireEvent.blur(box));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: '身份' })).toBeNull());
    expect(puts()).toEqual([]);
  });

  it('keeps a field saved while an earlier field\'s save is still on its way', async () => {
    const [get, put] = binding({});
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    let n = 0;
    await show([get!, { ...put!, handler: async (req) => (n++ === 0 ? (await held, put!.handler(req)) : put!.handler(req)) }]);
    await edit(await opened('身份'), '新的身份。');
    await edit(await opened('性格'), '急躁。');
    await act(async () => release());
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: { overrides: { identity: '新的身份。', personality: '急躁。' } } }));
    await waitFor(() => expect(row('identity').querySelector('[data-value]')?.textContent).toBe('新的身份。'));
  });

  it('leaves a field opened again open with its newer text when the save before it comes through', async () => {
    const [get, put] = binding({});
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    await show([get!, { ...put!, handler: async (req) => (await held, put!.handler(req)) }]);
    await edit(await opened('身份'), '新的身份。');
    await opened('性格');
    fireEvent.change(await opened('身份'), { target: { value: '更新的身份。' } });
    await act(async () => release());
    await waitFor(() => expect(row('identity').getAttribute('data-modified')).not.toBeNull());
    expect(screen.getByRole('textbox', { name: '身份' })).toHaveProperty('value', '更新的身份。');
  });

  it('reopens a changed 口头禅 with what was typed when its save fails', async () => {
    const failed = await openFailing();
    await more(lines()[0]!);
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '编辑' })));
    await edit(screen.getByRole('textbox', { name: '口头禅 1' }), '好！');
    await failed();
    await waitFor(() => expect(screen.getByRole('textbox', { name: '口头禅 1' })).toHaveProperty('value', '好！'));
  });

  it('keeps a 口头禅 being typed when an earlier save of the list fails meanwhile', async () => {
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const failed = await openFailing(held);
    await more(lines()[0]!);
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '编辑' })));
    await edit(screen.getByRole('textbox', { name: '口头禅 1' }), '好！');
    await act(async () => void fireEvent.click(within(row('catchphrases')).getByRole('button', { name: '添加口头禅' })));
    await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '口头禅 2' }), { target: { value: '新的一句' } }));
    await act(async () => release());
    await failed();
    expect(screen.getByRole('textbox', { name: '口头禅 2' })).toHaveProperty('value', '新的一句');
    expect(screen.queryByRole('textbox', { name: '口头禅 1' })).toBeNull();
  });
});

it('edits the card of a character made from a model, whose fields are empty', async () => {
  // model_tool.py CARD's editable fields.
  await open({}, { identity: '', personality: '', relationship: '', tone_rules: [], catchphrases: [] });
  await edit(await opened('身份'), '画师。');
  expect(puts()).toEqual([{ persona: { overrides: { identity: '画师。' } } }]);
});

it.each([
  ['the memory that holds it', { text: '小林', fact_id: 'f1' }, '小林', { sel: 'f1' }],
  ['档案 while only her card names you', { text: '管理员', fact_id: null }, '管理员', { view: 'about' }],
  ['档案 while nothing names you', { text: '', fact_id: null }, '尚未记录你的称呼', { view: 'about' }],
])('对你的称呼 is only shown, and opens %s', async (_, title, shown, query) => {
  // model_tool.py CARD's editable fields name no user.
  await show(binding({}, { identity: '', personality: '', relationship: '', tone_rules: [], catchphrases: [] }, title));
  expect(row('user_title').textContent).toContain(shown);
  fireEvent.click(within(row('user_title')).getByRole('button'));
  expect(screen.queryByRole('textbox')).toBeNull();
  const [path, search] = window.location.hash.split('?');
  expect([path, Object.fromEntries(new URLSearchParams(search))]).toEqual(['#/memory', expect.objectContaining(query)]);
});

describe('情绪表现', () => {
  const slide = async (name: string, value: number) => {
    const bar = screen.getByRole('slider', { name });
    await act(async () => void fireEvent.change(bar, { target: { value: String(value) } }));
  };
  const pick = async (name: string, option: string) => {
    await act(async () => void fireEvent.click(screen.getByRole('button', { name })));
    await act(async () => void fireEvent.click(screen.getByRole('option', { name: option })));
  };
  const saved = () => (puts().at(-1) as { persona: { overrides: object } | null } | undefined)?.persona;
  const show = () => act(async () => void fireEvent.click(screen.getByRole('button', { name: /^情绪表现/ })));
  const back = (name: string) => act(async () => void fireEvent.click(screen.getByRole('button', { name: `「${name}」恢复默认` })));

  it('is shut at first, and each control saves only what differs from her package beside what the user already changed', async () => {
    await open({ identity: '自设的身份。' });
    expect(screen.queryByRole('slider', { name: '容易开心' })).toBeNull();
    await show();
    expect(screen.getByRole('slider', { name: '容易开心' })).toHaveProperty('value', '120');
    await slide('容易开心', 90);
    await waitFor(() => expect(saved()).toEqual({ overrides: { identity: '自设的身份。', temper: { joy: 0.9 } } }));
    await slide('平时的活力', -12);
    await waitFor(() => expect(saved()).toMatchObject({ overrides: { temper: { joy: 0.9, energy: -0.12 } } }));
    await pick('摸头', '由角色自己决定');
    await waitFor(() => expect(saved()).toMatchObject({ overrides: { temper: { reactions: { pat: null } } } }));
    await pick('被夸', '害羞');
    await waitFor(() => expect(saved()).toMatchObject({ overrides: { temper: { reactions: { pat: null, praise: 'shy' } } } }));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '爱做的事' })));
    await slide('走动', 80);
    await waitFor(() => expect(saved()).toMatchObject({ overrides: { temper: { likes: { walk: 0.8 } } } }));
    // Each ↺ takes back its own item, and 恢复默认 the rest.
    await back('走动');
    await back('摸头');
    await back('平时的活力');
    await waitFor(() => expect(saved()).toEqual({ overrides: { identity: '自设的身份。', temper: { joy: 0.9, reactions: { praise: 'shy' } } } }));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '恢复默认' })));
    await waitFor(() => expect(saved()).toEqual({ overrides: { identity: '自设的身份。' } }));
  });

  it('says she will be low more often only while she is hurt easily and recovers slowly', async () => {
    await open({ temper: { hurt: 1.3, recover: 0.75 } });
    await show();
    expect(screen.queryByText('角色会更常低落')).toBeNull();
    await slide('恢复快慢', 70);
    expect(await within(row('temper.hurt')).findByText('角色会更常低落')).toBeTruthy();
  });

  it('with 心情变化 off holds the five that then change nothing and leads to the switch', async () => {
    window.location.hash = '';
    const bridge = createFakeBridge({ surface: 'main', still: true, routes: binding({}) });
    const read = bridge.settings.read;
    vi.spyOn(bridge.settings, 'read').mockImplementation(async () => {
      const s = await read();
      return { ...s, saved: { ...s.saved, 'beh.moods': false } };
    });
    window.agenticComplex = bridge;
    render(
      <QueryClientProvider client={createQueryClient()}>
        <PersonaPane character="si" toast={() => {}} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(row('identity')).toBeTruthy());
    await show();
    expect(await screen.findByText('「心情变化」已关闭')).toBeTruthy();
    for (const name of ['平时的活力', '容易开心', '容易受挫', '恢复快慢', '外露程度']) expect(screen.getByRole('slider', { name })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: '摸头' })).toHaveProperty('disabled', false);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '前往设置' })));
    expect(window.location.hash).toContain('beh.moods');
  });
});
