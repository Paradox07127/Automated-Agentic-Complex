// 角色 › 设定: the six persona rows over her package's text, each saved on leaving it as her binding's whole overrides, and 恢复默认 per row.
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
  if ((over.pane ?? props.pane) === 'persona') await screen.findByDisplayValue('管理员');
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

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('角色 › 设定', () => {
  it('offers 设定 on the overview name block', async () => {
    await open({}, { pane: 'overview' });
    expect(await screen.findByRole('button', { name: '设定' })).toBeTruthy();
  });

  it('heads the pane with a 设定 title, not a bar of one tab, and puts the six rows on one plate split by rules', async () => {
    await open();
    const panel = document.querySelector<HTMLElement>('[data-switch="panel"]')!;
    expect(within(panel).queryByRole('tablist')).toBeNull();
    expect(within(panel).getByRole('heading', { name: '设定' })).toBeTruthy();
    const rows = ['user_title', 'identity', 'personality', 'relationship', 'tone_rules', 'catchphrases'].map(row);
    const plate = rows[0]!.parentElement!;
    expect(rows.every((r) => r.parentElement === plate && !r.hasAttribute('data-theme'))).toBe(true);
    expect(plate.getAttribute('data-theme')).toBe('dark');
  });

  it('shows her package text in the six rows while nothing is overridden', async () => {
    await open();
    expect(screen.getByRole('textbox', { name: '称呼你' })).toHaveProperty('value', '管理员');
    expect(screen.getByRole('textbox', { name: '身份' })).toHaveProperty('value', '示例工业公司的外勤人员。');
    expect(screen.getByRole('textbox', { name: '性格' })).toHaveProperty('value', '温和、认真。');
    expect(screen.getByRole('textbox', { name: '和你' })).toHaveProperty('value', '把你当作可靠的同事。');
    expect(screen.getByRole('textbox', { name: '说话' })).toHaveProperty('value', '日常一到两句。\n不写动作旁白。');
    expect(screen.getByRole('textbox', { name: '口头禅 1' })).toHaveProperty('value', '嗯！');
    expect(screen.queryByRole('button', { name: /^恢复「/ })).toBeNull();
  });

  it('saves a changed row on leaving it, with the overrides already saved', async () => {
    await open({ identity: '自设的身份。' });
    await edit(screen.getByRole('textbox', { name: '称呼你' }), '前辈');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { identity: '自设的身份。', user_title: '前辈' } } }]));
  });

  it('sends nothing for a row left as it was', async () => {
    await open();
    await edit(screen.getByRole('textbox', { name: '性格' }), '温和、认真。');
    expect(puts()).toEqual([]);
  });

  it('marks an overridden row, and its 恢复默认 sends the overrides without it', async () => {
    await open({ identity: '自设的身份。', personality: '急躁。' });
    expect(screen.getByRole('textbox', { name: '性格' })).toHaveProperty('value', '急躁。');
    await act(async () => void fireEvent.click(within(row('personality')).getByRole('button', { name: '恢复「性格」默认值' })));
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { identity: '自设的身份。' } } }]));
    await waitFor(() => expect(screen.getByRole('textbox', { name: '性格' })).toHaveProperty('value', '温和、认真。'));
  });

  it('clears the whole override when the last overridden row goes back to the default', async () => {
    await open({ personality: '急躁。' });
    await act(async () => void fireEvent.click(within(row('personality')).getByRole('button', { name: '恢复「性格」默认值' })));
    await waitFor(() => expect(puts()).toEqual([{ persona: null }]));
  });

  it('refuses an empty row and keeps what is saved', async () => {
    await open();
    await edit(screen.getByRole('textbox', { name: '和你' }), '  ');
    expect(puts()).toEqual([]);
    expect(within(row('relationship')).getByText('不能为空')).toBeTruthy();
  });

  it('saves 说话 as one rule per line, without blank lines', async () => {
    await open();
    await edit(screen.getByRole('textbox', { name: '说话' }), '短一点。\n\n 别用敬称。 ');
    await waitFor(() => expect(puts()).toEqual([{ persona: { overrides: { tone_rules: ['短一点。', '别用敬称。'] } } }]));
  });

  it('saves 口头禅 as the whole list after a phrase changes, is added or is removed', async () => {
    await open();
    await edit(screen.getByRole('textbox', { name: '口头禅 1' }), '好！');
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: { overrides: { catchphrases: [{ phrase: '好！', when: '同意的时候。' }] } } }));
    await act(async () => void fireEvent.click(within(row('catchphrases')).getByRole('button', { name: '添加口头禅' })));
    await edit(screen.getByRole('textbox', { name: '口头禅 2' }), '前辈');
    await edit(screen.getByRole('textbox', { name: '口头禅 2 什么时候说' }), '他答应以后。');
    await waitFor(() =>
      expect(puts().at(-1)).toEqual({ persona: { overrides: { catchphrases: [{ phrase: '好！', when: '同意的时候。' }, { phrase: '前辈', when: '他答应以后。' }] } } }),
    );
    await act(async () => void fireEvent.click(within(row('catchphrases')).getByRole('button', { name: '删除口头禅 1' })));
    await waitFor(() => expect(puts().at(-1)).toEqual({ persona: { overrides: { catchphrases: [{ phrase: '前辈', when: '他答应以后。' }] } } }));
  });
});
