// 角色 › 设定: one card of fields and 口头禅; each field shows the package text and opens in place when pressed, saved on leaving it as the binding's whole overrides; 已改 and 恢复角色包原文 per field.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { MOTIONS } from '../../src/mock/character';
import type { MockRoute } from '../../src/mock/types';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';

const noop = () => {};

const props: OperatorProps = {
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
function binding(overrides: Record<string, unknown>): MockRoute[] {
  let saved = overrides;
  const body = () => ({
    character_id: 'si',
    revision: 1,
    voice: null,
    motion: { driver: 'game', source: 'global' },
    persona: { overrides: saved, defaults: DEFAULTS, source: Object.keys(saved).length ? 'user' : 'package' },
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

async function open(overrides: Record<string, unknown> = {}, over: Partial<OperatorProps> = {}) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: binding(overrides) });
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
  it('offers 设定 on the overview name block', async () => {
    await open({}, { pane: 'overview' });
    const block = await waitFor(() => {
      const b = document.querySelector<HTMLElement>('[data-nameplate]');
      expect(b).not.toBeNull();
      return b!;
    });
    expect(within(block).getByRole('button', { name: '设定' })).toBeTruthy();
  });

  it('heads the pane with 设定 and puts the five fields and 口头禅 on one card, with no tabs', async () => {
    await open();
    const panel = document.querySelector<HTMLElement>('[data-switch="panel"]')!;
    expect(within(panel).queryByRole('tablist')).toBeNull();
    expect(within(panel).getByText('设定')).toBeTruthy();
    const rows = ['user_title', 'identity', 'personality', 'relationship', 'tone_rules', 'catchphrases'].map(row);
    expect(rows.every((r) => r != null)).toBe(true);
  });

  it('shows her package text whole as each field\'s value, with no text box until the value is pressed', async () => {
    await open();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(row('user_title').querySelector('[data-value="line"]')?.textContent).toBe('管理员');
    expect(row('identity').querySelector('[data-value="line"]')?.textContent).toBe('示例工业公司的外勤人员。');
    // The rules read as one paragraph; the box to type in has one per line.
    expect(row('tone_rules').querySelector('[data-value="line"]')?.textContent).toBe('日常一到两句。不写动作旁白。');
    expect(await opened('说话风格')).toHaveProperty('value', '日常一到两句。\n不写动作旁白。');
    expect(within(row('identity')).queryByText('已改')).toBeNull();
  });

  it('saves a changed row on leaving it, with the overrides already saved', async () => {
    await open({ identity: '自设的身份。' });
    await edit(await opened('对你的称呼'), '前辈');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { identity: '自设的身份。', user_title: '前辈' } } }]));
  });

  it('sends nothing for a row left as it was', async () => {
    await open();
    await edit(await opened('性格'), '温和、认真。');
    expect(puts()).toEqual([]);
  });

  it('marks an overridden field 已改, and 恢复角色包原文 in its ··· sends the overrides without it', async () => {
    await open({ identity: '自设的身份。', personality: '急躁。' });
    expect(row('personality').querySelector('[data-value]')?.textContent).toBe('急躁。');
    expect(within(row('personality')).getByText('已改')).toBeTruthy();
    await restore('personality');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { identity: '自设的身份。' } } }]));
    await waitFor(() => expect(row('personality').querySelector('[data-value]')?.textContent).toBe('温和、认真。'));
  });

  it('greys 恢复角色包原文 on a field still as her package wrote it, and sends nothing when it is pressed', async () => {
    await open();
    await more(row('identity'));
    const item = screen.getByRole('menuitem', { name: '恢复角色包原文' });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    await act(async () => void fireEvent.click(item));
    expect(puts()).toEqual([]);
  });

  it('draws the field being typed in as the editing row, its ··· and 已改 out of the way', async () => {
    await open({ personality: '急躁。' });
    await opened('性格');
    const doc = row('personality').querySelector('[data-stub="DocRow"]')!;
    expect(doc.hasAttribute('data-editing')).toBe(true);
    expect(within(row('personality')).queryByRole('button', { name: '更多' })).toBeNull();
    expect(within(row('personality')).queryByText('已改')).toBeNull();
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

  it('saves 说话 as one rule per line, without blank lines', async () => {
    await open();
    await edit(await opened('说话风格'), '短一点。\n\n 别用敬称。 ');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { tone_rules: ['短一点。', '别用敬称。'] } } }]));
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

  it('drops a phrase added and left empty, and sends nothing for it', async () => {
    await open();
    await act(async () => void fireEvent.click(within(row('catchphrases')).getByRole('button', { name: '＋ 添加口头禅' })));
    await act(async () => void fireEvent.blur(screen.getByRole('textbox', { name: '口头禅 2' })));
    expect(phrases()).toEqual(['嗯！']);
    expect(puts()).toEqual([]);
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

  it('shows the package 口头禅 after 恢复角色包原文 in a phrase\'s ···', async () => {
    await open({ catchphrases: [{ phrase: '自设。', when: '' }] });
    expect(phrases()).toEqual(['自设。']);
    await more(capsules()[0]!);
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '恢复角色包原文' })));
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

  it('puts her name and 声线 plate at the lower left of 设定', async () => {
    await open();
    const plate = document.querySelector<HTMLElement>('[data-nameplate-low]')!;
    expect(within(plate).getByText('示例乙')).toBeTruthy();
    expect(within(plate).getByText('声线 · 默认')).toBeTruthy();
  });
});
