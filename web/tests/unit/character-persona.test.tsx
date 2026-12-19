// 角色 › 设定: 设定 and 口头禅 tabs over one archive head; each row shows her package text and opens in place with ⋯, saved on leaving it as her binding's whole overrides, and 恢复默认 per row.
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
/** Opens a row's editor with its ⋯ key and returns its text box. */
const opened = async (label: string) => {
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: `编辑「${label}」` })));
  return screen.getByRole('textbox', { name: label });
};
const toPhrases = async () => act(async () => void fireEvent.click(screen.getByRole('tab', { name: '口头禅' })));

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

  it('heads the pane with the 设定 and 口头禅 text tabs and one archive head over the rows', async () => {
    await open();
    const panel = document.querySelector<HTMLElement>('[data-switch="panel"]')!;
    const tabs = within(within(panel).getByRole('tablist')).getAllByRole('tab');
    expect(tabs.map((x) => x.textContent)).toEqual(['设定', '口头禅']);
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(panel.querySelectorAll('[data-archive-head]')).toHaveLength(1);
    const rows = ['user_title', 'identity', 'personality', 'relationship', 'tone_rules'].map(row);
    expect(rows.every((r) => r != null)).toBe(true);
    expect(row('catchphrases')).toBeNull();
  });

  it('shows her package text as each row\'s value, the short one in a pill, with no text box until ⋯ opens it', async () => {
    await open();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(row('user_title').querySelector('[data-value="pill"]')?.textContent).toBe('管理员');
    expect(row('identity').querySelector('[data-value="line"]')?.textContent).toBe('示例工业公司的外勤人员。');
    expect(row('tone_rules').querySelector('[data-value="line"]')?.textContent).toBe('日常一到两句。 不写动作旁白。');
    expect(await opened('说话')).toHaveProperty('value', '日常一到两句。\n不写动作旁白。');
    expect(screen.getByRole('button', { name: '编辑「说话」' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('button', { name: /^恢复「/ })).toBeNull();
  });

  it('saves a changed row on leaving it, with the overrides already saved', async () => {
    await open({ identity: '自设的身份。' });
    await edit(await opened('称呼你'), '前辈');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { identity: '自设的身份。', user_title: '前辈' } } }]));
  });

  it('sends nothing for a row left as it was', async () => {
    await open();
    await edit(await opened('性格'), '温和、认真。');
    expect(puts()).toEqual([]);
  });

  it('marks an overridden row, and its 恢复默认 sends the overrides without it', async () => {
    await open({ identity: '自设的身份。', personality: '急躁。' });
    expect(row('personality').querySelector('[data-value]')?.textContent).toBe('急躁。');
    await act(async () => void fireEvent.click(within(row('personality')).getByRole('button', { name: '恢复「性格」默认值' })));
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { identity: '自设的身份。' } } }]));
    await waitFor(() => expect(row('personality').querySelector('[data-value]')?.textContent).toBe('温和、认真。'));
  });

  it('clears the whole override when the last overridden row goes back to the default', async () => {
    await open({ personality: '急躁。' });
    await act(async () => void fireEvent.click(within(row('personality')).getByRole('button', { name: '恢复「性格」默认值' })));
    await waitFor(() => expect(puts()).toEqual([{ persona: null }]));
  });

  it('refuses an empty row and keeps what is saved', async () => {
    await open();
    await edit(await opened('和你'), '  ');
    expect(puts()).toEqual([]);
    expect(within(row('relationship')).getByText('不能为空')).toBeTruthy();
  });

  it('saves 说话 as one rule per line, without blank lines', async () => {
    await open();
    await edit(await opened('说话'), '短一点。\n\n 别用敬称。 ');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { tone_rules: ['短一点。', '别用敬称。'] } } }]));
  });

  it('lists 口头禅 as pills under its own tab and saves the whole list after a phrase changes, is added or is removed', async () => {
    await open();
    await toPhrases();
    const list = () => row('catchphrases');
    expect(within(list()).getAllByRole('listitem').map((li) => li.querySelector('[data-value="pill"]')?.textContent)).toEqual(['嗯！']);
    await edit(await opened('口头禅 1'), '好！');
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: { overrides: { catchphrases: [{ phrase: '好！', when: '同意的时候。' }] } } }));
    await act(async () => void fireEvent.click(within(list()).getByRole('button', { name: '添加口头禅' })));
    await edit(screen.getByRole('textbox', { name: '口头禅 2' }), '前辈');
    await edit(screen.getByRole('textbox', { name: '口头禅 2 什么时候说' }), '他答应以后。');
    await waitFor(() =>
      expect(puts().at(-1)).toEqual({ persona: { overrides: { catchphrases: [{ phrase: '好！', when: '同意的时候。' }, { phrase: '前辈', when: '他答应以后。' }] } } }),
    );
    await act(async () => void fireEvent.click(within(list()).getByRole('button', { name: '删除口头禅 1' })));
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: { overrides: { catchphrases: [{ phrase: '前辈', when: '他答应以后。' }] } } }));
  });

  it('puts her name and 声线 plate at the lower left of 设定', async () => {
    await open();
    const plate = document.querySelector<HTMLElement>('[data-nameplate-low]')!;
    expect(within(plate).getByText('示例乙')).toBeTruthy();
    expect(within(plate).getByText('声线')).toBeTruthy();
    expect(within(plate).getByText('默认')).toBeTruthy();
  });
});
