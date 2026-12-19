// 总览名字块的客观信息：档案条、外观 / 版本 / 占用，和默认收起的人事档案。
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { MOTIONS } from '../../src/mock/character';
import { NameBlock, type PackageProfile } from '../../src/pages/character/NameBlock';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { HeaderSlotContext } from '../../src/shell/headerSlot';

let bridge: AgenticComplexBridge;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const PROFILE: PackageProfile = {
  fields: [
    { key: 'en', label: '英文名', value: 'NAME' },
    { key: 'code', label: '代号', value: '代号乙' },
    { key: 'gender', label: '性别', value: '女' },
    { key: 'id', label: '身份认证', value: '示例公司' },
    { key: 'birthday', label: '生日', value: '■■' },
    { key: 'race', label: '种族', value: null },
  ],
  records: ['第一段。', '第二段。'],
};

const chipTexts = () => within(screen.getByRole('list', { name: '角色档案' })).getAllByRole('listitem').map((li) => li.textContent);

describe('the name block facts', () => {
  it('shows the profile items as chips, without 英文名, a missing value or a 代号 equal to the name', () => {
    const { rerender } = render(<NameBlock name="示例乙" activity={null} offline={false} facts={{ profile: PROFILE }} />);
    expect(chipTexts()).toEqual(['代号代号乙', '性别女', '身份认证示例公司', '生日■■']);
    const same = { ...PROFILE, fields: PROFILE.fields.map((f) => (f.label === '代号' ? { ...f, value: '示例乙' } : f)) };
    rerender(<NameBlock name="示例乙" activity={null} offline={false} facts={{ profile: same }} />);
    expect(chipTexts()).toEqual(['性别女', '身份认证示例公司', '生日■■']);
  });

  it('keeps each profile value on one line with its whole text as its title, and the voice in 这个角色包', () => {
    render(<NameBlock name="示例乙" activity={null} offline={false} voice={{ voiceId: 'v_si', language: 'zh' }} facts={{ look: '夏装', profile: PROFILE }} />);
    const v = within(screen.getByRole('list', { name: '角色档案' })).getByText('示例公司');
    expect(v.title).toBe('示例公司');
    const pack = screen.getByRole('region', { name: '这个角色包' });
    expect([...pack.querySelectorAll('dt')].map((d) => d.textContent)).toEqual(['外观', '声线']);
    expect(within(pack).getByText('v_si').parentElement?.textContent).toBe('v_siZH');
  });

  it('names the whole voice id and its language in the voice title, so a cut id can be read in full', () => {
    const id = `v_si_${'x'.repeat(60)}`;
    render(<NameBlock name="示例乙" activity={null} offline={false} voice={{ voiceId: id, language: 'zh' }} />);
    const voice = within(screen.getByRole('region', { name: '这个角色包' })).getByText(id).parentElement!;
    expect(voice.title).toContain(id);
    expect(voice.title).toContain('ZH');
  });

  it('lists 外观, 版本 and 占用', () => {
    render(<NameBlock name="示例乙" activity={null} offline={false} facts={{ look: '夏装', version: '1.2.0', bytes: 1.5 * 1024 ** 3 }} />);
    const lines = [...document.querySelectorAll('dl > div')].map((d) => [d.querySelector('dt')?.textContent, d.querySelector('dd')?.textContent]);
    expect(lines).toEqual([
      ['外观', '夏装'],
      ['版本', '1.2.0'],
      ['占用', '1.5 GB'],
    ]);
  });

  it('keeps the full file under 人事档案 folded until its fold is clicked', () => {
    render(<NameBlock name="示例乙" activity={null} offline={false} facts={{ profile: PROFILE }} />);
    expect(screen.getByRole('region', { name: '人事档案' }).contains(screen.getByRole('list', { name: '角色档案' }))).toBe(true);
    const head = screen.getByRole('button', { name: '档案全文' });
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('第一段。')).toBeNull();
    fireEvent.click(head);
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('第一段。').tagName).toBe('P');
    expect(screen.getByText('第二段。')).toBeTruthy();
    fireEvent.click(head);
    expect(screen.queryByText('第一段。')).toBeNull();
  });

  it('draws none of it without a profile, and no 人事档案 without records', () => {
    render(<NameBlock name="示例乙" activity={null} offline={false} facts={{ profile: { fields: [], records: [] } }} />);
    expect(screen.queryByRole('list', { name: '角色档案' })).toBeNull();
    expect(screen.queryByRole('region', { name: '人事档案' })).toBeNull();
    expect(document.querySelector('dl')).toBeNull();
  });
});

describe('the overview', () => {
  const props: OperatorProps = {
    roster: [{ id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, version: '1.0.0', bytes: 300 * 1024 ** 2,
      appearances: [{ id: 'default', name: '默认外观', desc: '' }] }],
    current: 'si',
    sw: { state: { phase: 'idle' }, request: () => {}, retry: () => {}, dismiss: () => {} },
    offline: false,
    backoff: null,
    onRestart: () => {},
    actions: MOTIONS,
    motionsError: null,
    onRetryMotions: () => {},
    charState: null,
    toast: () => {},
    pane: 'overview',
  };

  function inShell(p: OperatorProps, client = createQueryClient()) {
    const bottom = document.createElement('div');
    document.body.append(bottom);
    render(
      <QueryClientProvider client={client}>
        <HeaderSlotContext.Provider value={{ right: null, action: null, bottom }}>
          <Operator {...p} />
        </HeaderSlotContext.Provider>
      </QueryClientProvider>,
    );
    return () => bottom.remove();
  }

  const calls = (req: { mock: { calls: unknown[][] } }) => req.mock.calls.filter((c) => c[1] === '/characters/si/profile');

  it('reads her profile once and shows it with her outfit, version and size', async () => {
    const req = vi.spyOn(bridge.agentd, 'request');
    const done = inShell(props);
    await waitFor(() => expect(chipTexts()).toEqual(['性别女', '身份认证示例工业公司 · 外勤人员', '生日■■', '种族示例族']));
    expect(screen.getByText('默认外观')).toBeTruthy();
    expect(screen.getByText('300 MB')).toBeTruthy();
    expect(calls(req)).toHaveLength(1);
    done();
  });

  it('keeps the rest of the block when the read fails', async () => {
    const send = bridge.agentd.request.bind(bridge.agentd);
    const req = vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: never, path: string, ...rest: never[]) =>
      path === '/characters/si/profile' ? Promise.reject({ code: 'unavailable' }) : send(method, path, ...rest)) as never);
    const done = inShell(props);
    await waitFor(() => expect(calls(req)).toHaveLength(1));
    expect(screen.getByText('默认外观')).toBeTruthy();
    expect(screen.queryByRole('list', { name: '角色档案' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    done();
  });

  it('reads a failed profile again when the roster is read again', async () => {
    const send = bridge.agentd.request.bind(bridge.agentd);
    let down = true;
    const req = vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: never, path: string, ...rest: never[]) =>
      path === '/characters/si/profile' && down ? Promise.reject({ code: 'unavailable' }) : send(method, path, ...rest)) as never);
    const client = createQueryClient();
    const done = inShell(props, client);
    await waitFor(() => expect(calls(req)).toHaveLength(1));
    down = false;
    await act(async () => void client.invalidateQueries({ queryKey: ['character'] }));
    await waitFor(() => expect(chipTexts()).toContain('种族示例族'));
    done();
  });
});
