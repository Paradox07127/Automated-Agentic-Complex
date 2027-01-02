import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SayResult } from '../../src/bridge';
import type { AgentdResponse, DesktopAnchor, DropItem, StackPayload } from '../../src/bridge/protocol';
import i18n from '../../src/i18n';
import { DEFAULT_PLUGINS, setRunningPlugins } from '../../src/shell/plugins';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { WIRE_APPROVALS, WIRE_INTERACTIONS } from '../../src/mock/fixtures/wire/work';
import { desktopHarness, state } from './desktopHarness';
import { stubMatchMedia } from './mediaStub';
// Loaded here, not inside a test: a cold load on a busy machine outlasts the wait of the first test that needs it.
import '../../src/locales/en';
import { pressKey } from './pressKey';
import { settled } from './settled';

const media = stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  localStorage.clear();
  setRunningPlugins(DEFAULT_PLUGINS);
});

type Card = StackPayload['cards'][number];

function mount(answers?: Parameters<typeof desktopHarness>[1]) {
  const h = desktopHarness('#/bubble', answers);
  render(<BubbleRoot />);
  return h;
}

/** Shown, not in the last card kept fading for a moment after it went. */
const said = (text: string) => screen.queryByText(text, { ignore: '[inert] *, script, style' });
const click = (name: string | RegExp, within_: HTMLElement = document.body) => act(async () => void fireEvent.click(within(within_).getByRole('button', { name })));
const run = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
/** Her bubble, the window it grows into, or the input alone: one element. */
const talk = (...sizes: ('bubble' | 'window' | 'capsule')[]) => document.querySelector<HTMLElement>(sizes.map((s) => `[data-talk="${s}"]:not([inert] *)`).join());
const win = () => talk('window');
const box = () => within(screen.getByRole('dialog', { name: '快速输入' })).getByRole('textbox');
const send = (text: string) => act(async () => {
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.keyDown(box(), { key: 'Enter' });
});

const CANCEL = 'POST /turn/cancel';
const cancelled = (line: boolean) => ({ status: 202, body: { generation: 2, cancelled: { line, speech: false, observation: false } } });
const OWN = { code: 'long_dwell', kind: 'comment', text: '你在这个窗口停了 12 分钟' };
const THOUGHT = { id: 't1', text: '测试又红了，像是同一个超时。' };
/** What agentd adds to a thought's line. */
const THINKS = { final: true, reason: { code: 'thought' }, conversation_id: 'thoughts', offer: null, reply: null };

function approval(dangerous = false): Card {
  const now = Date.now();
  return {
    id: 'a1', kind: 'approval', at: now,
    item: {
      id: 'a1', kind: 'approval', task_id: null, title: '运行命令', source: 'Codex', since: now, generation: 1, approval_kind: 'tool', agent: 'codex',
      display_session: 's1', session_id: 's1', tool: 'Bash', cmd: 'rm -rf build', cwd: '~/x', dangerous, ...(dangerous && { danger_rule: 'rm_recursive' }),
      options: ['allow', 'deny'], session_scope: null, dispatch: null, status: 'pending', work: null, seconds_left: 48, fetched_at: now,
    },
  };
}
const asking = () => screen.queryByRole('alertdialog', { name: /^待批准：/ });
const DECISION = '/approvals/a1/decision';
/** An approval as agentd's stack lists it. */
const listed = (id: string, at: number) => ({ id, kind: 'approval', at, fetched_at: Date.now(), approval: { ...WIRE_APPROVALS[0], request_id: id, source: 'codex', cwd: '~/work/app' } });

describe('an approval', () => {
  it('decides on 批准, and one that did not go out keeps the card and says so', async () => {
    const h = mount({ [`POST ${DECISION}`]: { status: 0, body: null, error: { code: 'declined' } } });
    await h.push.cards(approval());
    expect(asking()!.textContent).toContain('rm -rf build');
    expect(h.posted(DECISION)).toEqual([]);
    await settled();
    await click('批准', asking()!);
    expect(h.posted(DECISION)).toEqual([{ decision: 'allow', generation: 1 }]);
    within(asking()!).getByRole('alert');
    within(asking()!).getByRole('button', { name: '拒绝' });
  });

  it('lets the same go on without asking in this session when it is offered, and says what; the next card starts without it', async () => {
    const h = mount();
    const offer = (id: string, at: number) => ({ ...listed(id, at), approval: { ...listed(id, at).approval, dangerous: false, options: ['allow', 'allow_session', 'deny'], session_scope: { kind: 'rule', detail: 'npm test' } } });
    await h.push.cards();
    await h.push.event('stack', { cards: [offer('a1', 1), offer('a2', 2)] });
    await settled();
    expect(asking()!.textContent).toContain('本会话后续不再询问：npm test');
    await act(async () => fireEvent.click(within(asking()!).getByRole('checkbox', { name: '本会话都允许同类操作' })));
    await click('批准', asking()!);
    expect(h.posted(DECISION)).toMatchObject([{ decision: 'allow_session' }]);
    expect(within(asking()!).getByRole<HTMLInputElement>('checkbox').checked).toBe(false);
  });

  it('takes no other decision while one is on its way, and one can when it did not go out', async () => {
    let answer: (r: AgentdResponse<unknown>) => void = () => {};
    const h = mount({ [`POST ${DECISION}`]: () => new Promise((r) => (answer = r)) });
    await h.push.cards(approval());
    await settled();
    await click('拒绝', asking()!);
    await click('批准', asking()!);
    expect(h.posted(DECISION)).toEqual([{ decision: 'deny', generation: 1 }]);
    await act(async () => answer({ status: 0, body: null, error: { code: 'offline' } }));
    await click('批准', asking()!);
    expect(h.posted(DECISION)).toHaveLength(2);
  });

  it('goes once agentd took the decision, so it cannot be decided twice', async () => {
    const h = mount();
    await h.push.cards();
    await h.push.event('stack', { cards: [listed('a1', 1)] });
    expect(asking()!.textContent).toContain('Codex │ app');
    await settled();
    await click('批准', asking()!);
    expect(h.posted(DECISION)).toHaveLength(1);
    expect(asking()).toBeNull();
  });

  it('that takes the place of the one just approved is not approved by the rest of the double click', async () => {
    const h = mount();
    await h.push.cards();
    await h.push.event('stack', { cards: [listed('a1', 1), listed('a2', 2)] });
    await settled();
    await click('批准', asking()!);
    await click('批准', asking()!);
    expect([h.posted(DECISION).length, h.posted('/approvals/a2/decision').length]).toEqual([1, 0]);
    await settled();
    await click('批准', asking()!);
    expect(h.posted('/approvals/a2/decision')).toHaveLength(1);
  });

  it.each(['click', 'Enter', ' '])('a dangerous one takes two separate presses (%s), and a held key is one press', async (how) => {
    const h = mount();
    await h.push.cards(approval(true));
    const approve = () => within(asking()!).getByRole('button', { name: /批准/ });
    const press = () => act(async () => (how === 'click' ? void fireEvent.click(approve()) : pressKey(approve(), how)));
    await press();
    await press();
    await settled();
    await act(async () => pressKey(approve(), 'Enter', true));
    expect(h.posted(DECISION)).toEqual([]);
    await press();
    expect(h.posted(DECISION)).toHaveLength(1);
  });

  it('work for Claude Code or Codex is approved on its full card, where the user says what it may do in the folder', async () => {
    const h = mount();
    await h.push.cards();
    const dispatch = { target: 'codex', cwd: '/w/p', prompt: 'x', source: 'agent', utterance: null, modes: ['read_only', 'workspace_write'], mode: 'read_only', once: false, cwd_from: null, title: '修断线' };
    await h.push.event('stack', { cards: [{ id: 'a1', kind: 'approval', at: 1, fetched_at: Date.now(), approval: { ...WIRE_APPROVALS[0], request_id: 'a1', kind: 'dispatch', dangerous: false, danger_rule: null, dispatch } }] });
    expect(within(asking()!).queryByRole('button', { name: '批准' })).toBeNull();
    await click('详情', asking()!);
    expect(h.openMain).toHaveBeenCalledExactlyOnceWith('/tasks?sel=a1&focus=task-a1');
    expect(h.posted(DECISION)).toEqual([]);
  });

  it('a failure without a reason shows its title alone', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const h = mount();
    await h.push.cards({ id: 'announce-1', kind: 'error', at: 1, task_id: 's1', title: 'codex 的会话出错了', reason: '' });
    expect(said('codex 的会话出错了')).toBeTruthy();
  });

  it.each([['error', { kind: 'error', title: '「日常」没有跑成', reason: '' }], ['done', { kind: 'notice', variant: 'done', title: '「日常」跑完了' }]] as const)(
    'the %s card of something with no page of its own has no button to one', async (_, card) => {
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
      const h = mount();
      await h.push.cards({ id: 'announce-2', at: 1, task_id: '', ...card });
      expect(said(card.title)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^(查看详情|打开)$/ })).toBeNull();
      await h.push.cards({ id: 'announce-3', at: 2, task_id: 's1', ...card });
      screen.getByRole('button', { name: /^(查看详情|打开)$/ });
    });

  it('does not carry what another card could not send', async () => {
    const h = mount();
    vi.spyOn(h.bridge.stack, 'decide').mockRejectedValue(new Error('外壳没有响应'));
    const hint: Card = { id: 'voice-hint', kind: 'notice', variant: 'voice', at: 1, phase: 'download_failed', title: '语音识别模型下载失败', text: '网络断开' };
    await h.push.cards(hint);
    await click('重试');
    screen.getByRole('alert');
    await h.push.cards(hint, approval());
    expect(within(asking()!).queryByRole('alert')).toBeNull();
  });

  it('shows at once beside the open input, takes neither its focus nor its text, and no Enter there decides it', async () => {
    const h = mount();
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    const field = box();
    field.focus();
    fireEvent.change(field, { target: { value: '写到一半' } });
    await h.push.cards(approval());
    expect(asking()).not.toBeNull();
    expect(box()).toBe(field);
    expect(document.activeElement).toBe(field);
    expect((field as HTMLTextAreaElement).value).toBe('写到一半');
    await act(async () => pressKey(field, 'Enter'));
    expect(h.posted(DECISION)).toEqual([]);
    // A press on the card leaves the keyboard with the input.
    expect(fireEvent.mouseDown(within(asking()!).getByRole('button', { name: '批准' }))).toBe(false);
    await settled();
    await click('批准', asking()!);
    expect(h.posted(DECISION)).toHaveLength(1);
  });
});

describe('a question of hers', () => {
  const ID = WIRE_INTERACTIONS[0]!.request_id;
  const ANSWER = `/agent/interactions/${ID}/answer`;
  const stack = { cards: [{ id: ID, kind: 'question', at: 1, request: WIRE_INTERACTIONS[0] }] };
  const question = () => screen.queryByRole('form', { name: '周报里要不要包含外部会话的提交？' });

  it.each([true, false])('shows with its answers, the input open: %s, and a picked one is sent', async (open) => {
    const h = mount();
    if (open) await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.cards();
    await h.push.event('stack', stack);
    await act(async () => void fireEvent.click(within(question()!).getByRole('radio', { name: '不包含' })));
    expect(h.posted(ANSWER)).toEqual([{ expected_version: 1, answers: { scope: ['不包含'] } }]);
    expect(question()).toBeNull();
  });

  it('comes back with the answer agentd kept, not with older words', async () => {
    const h = mount();
    await h.push.cards();
    await h.push.event('stack', stack);
    await act(async () => void fireEvent.change(within(question()!).getByRole('textbox'), { target: { value: '只要标题' } }));
    await act(async () => void fireEvent.click(within(question()!).getByRole('radio', { name: '不包含' })));
    await h.push.event('stack', { cards: [] });
    const back = { ...WIRE_INTERACTIONS[0]!, revision: 3, generation: 3, answer: { answers: { scope: ['不包含', '只要标题'] }, error: 'product_login_required' } };
    await h.push.event('stack', { cards: [{ ...stack.cards[0], request: back }] });
    await click('继续');
    expect(h.posted(ANSWER).at(-1)).toEqual({ expected_version: 3, answers: { scope: ['不包含', '只要标题'] } });
  });

  it('keeps the keyboard while an answer is written beside an empty input, which else closes by itself', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.cards();
    await h.push.event('stack', stack);
    const release = vi.spyOn(h.bridge.window, 'releaseKey');
    const field = within(question()!).getByRole('textbox');
    field.focus();
    await run(60_000);
    expect(release).not.toHaveBeenCalled();
  });

  it('left for another app holds up neither an approval nor the end of an empty input, and keeps its words', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.cards();
    await h.push.event('stack', stack);
    const field = () => within(question()!).getByRole<HTMLTextAreaElement>('textbox');
    field().focus();
    await act(async () => void fireEvent.change(field(), { target: { value: '只要标题' } }));
    // The page keeps its focused element while the window has no focus.
    const away = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    await act(async () => void fireEvent.blur(field()));
    await h.push.event('stack', { cards: [...stack.cards, listed('a1', 2)] });
    expect(asking()).not.toBeNull();
    await h.push.event('stack', stack);
    expect(field().value).toBe('只要标题');
    field().focus();
    await run(60_000);
    expect(screen.queryByRole('dialog', { name: '快速输入' })).toBeNull();
    away.mockRestore();
  });

  it('takes a written answer: its field gets the keyboard without opening the input, and Escape or the answer gives it back', async () => {
    const h = mount();
    const opened = vi.spyOn(h.bridge.desktop, 'action').mockResolvedValue(null as never);
    const keyed = vi.spyOn(h.bridge.window, 'takeKey');
    const released = vi.spyOn(h.bridge.window, 'releaseKey');
    await h.push.cards();
    await h.push.event('stack', stack);
    const field = within(question()!).getByRole('textbox');
    const press = () => act(async () => {
      fireEvent.mouseDown(field);
      field.focus();
    });
    await press();
    await act(async () => void fireEvent.keyDown(field, { key: 'Escape' }));
    expect([opened, keyed, released].map((f) => f.mock.calls.length)).toEqual([0, 1, 1]);
    await press();
    await act(async () => void fireEvent.change(field, { target: { value: '只要标题' } }));
    await act(async () => void fireEvent.keyDown(field, { key: 'Enter' }));
    expect(h.posted(ANSWER)).toEqual([{ expected_version: 1, answers: { scope: ['只要标题'] } }]);
    expect([opened, keyed, released].map((f) => f.mock.calls.length)).toEqual([0, 2, 2]);
  });

  it('and the open input beside it each get the keyboard at a press on their field, which another window may have taken', async () => {
    const h = mount();
    const keyed = vi.spyOn(h.bridge.window, 'takeKey');
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    const input = screen.getByRole('dialog', { name: '快速输入' });
    await h.push.cards();
    await h.push.event('stack', stack);
    for (const box of [question()!, input]) {
      keyed.mockClear();
      await act(async () => void fireEvent.mouseDown(within(box).getByRole('textbox')));
      // With an id it would open another input.
      expect(keyed.mock.calls).toEqual([[]]);
    }
  });

  it('keeps its place and its words when an approval comes, and its words when a drop takes its place', async () => {
    const h = mount();
    const released = vi.spyOn(h.bridge.window, 'releaseKey');
    const field = () => within(question()!).getByRole<HTMLTextAreaElement>('textbox');
    await h.push.cards();
    await h.push.event('stack', stack);
    await act(async () => {
      fireEvent.mouseDown(field());
      field().focus();
      fireEvent.change(field(), { target: { value: '写到一半' } });
    });
    await h.push.event('stack', { cards: [...stack.cards, listed('a1', 2)] });
    expect([asking(), field().value, released.mock.calls.length]).toEqual([null, '写到一半', 0]);
    screen.getByText(/另有 1 项/);
    await h.push.event('stack', stack);
    await h.push.cards({ id: 'drop-1', kind: 'notice', variant: 'drop', at: 3, title: '拖给角色', truncated: false, items: [{ kind: 'file', path: '/a/a.pdf', name: 'a.pdf', handle: 'H1' }] });
    expect(question()).toBeNull();
    await click('关闭');
    expect(field().value).toBe('写到一半');
    await act(async () => field().focus());
    await h.push.event('stack', { cards: [...stack.cards, listed('a1', 2)] });
    await act(async () => void fireEvent.keyDown(field(), { key: 'Enter' }));
    expect(h.posted(ANSWER)).toEqual([{ expected_version: 1, answers: { scope: ['写到一半'] } }]);
    expect(asking()).not.toBeNull();
  });
});

describe('a decision the shell did not send', () => {
  it.each([
    ['its sentence', 'failed', 'The helper is not running', /The helper is not running/],
    ['the words of its code', 'offline', 'connect ECONNREFUSED 127.0.0.1', /后台服务未运行/],
  ])('says %s', async (_, code, detail, words) => {
    const h = mount();
    vi.spyOn(h.bridge.stack, 'decide').mockRejectedValue(Object.assign(new Error(`${code}: ${detail}`), { code, detail }));
    await h.push.cards({ id: 'voice-hint', kind: 'notice', variant: 'voice', at: 1, phase: 'download_failed', title: '语音识别模型下载失败', text: '网络断开' });
    await click('重试');
    expect(screen.getByRole('alert').textContent).toMatch(words);
    expect(screen.getByRole('alert').textContent).not.toMatch(/ECONNREFUSED|failed/);
  });
});

describe('a due reminder', () => {
  const reminder: Card = { id: 'rem-1', kind: 'notice', variant: 'reminder', at: 1, title: '关台灯', timed_revisions: { a: 2, b: 4 } };

  it('is seen once it shows, and stays until 关闭, which settles every reminder on it', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.cards(approval());
    await h.push.event('stack', { cards: [reminder] });
    expect(h.posted('/timed/a/seen')).toEqual([]);
    await h.push.state(state({ away: true }));
    await h.push.cards();
    await run(600_000);
    expect(said('关台灯')).not.toBeNull();
    expect(h.posted('/timed/a/seen')).toEqual([]);
    await h.push.state(state({}));
    for (const [id, revision] of [['a', 2], ['b', 4]]) {
      expect(h.posted(`/timed/${id}/seen`)).toEqual([{ revision }]);
      expect(h.posted(`/timed/${id}/complete`)).toHaveLength(0);
    }
    await click('关闭');
    expect(h.posted('/timed/a/complete')).toEqual([{ revision: 2 }]);
    expect(h.posted('/timed/b/complete')).toEqual([{ revision: 4 }]);
    expect(said('关台灯')).toBeNull();
    // agentd drops the card itself once they are settled, and answers a later collapse with 404.
    expect(h.posted('/stack/cards/rem-1/collapse')).toEqual([]);
  });

  it('tells the user when a newer reminder replaced the one they tried to snooze', async () => {
    const h = mount({ 'POST /timed/a/snooze': { status: 409, body: null, error: { code: 'timed_changed' } } });
    await h.push.cards({ ...reminder, timed_revisions: { a: 2 } });
    await click('15 分钟后再提醒');
    expect(h.posted('/timed/a/snooze')).toEqual([{ minutes: 15, revision: 2 }]);
    screen.getByText(/已在其他位置更新/);
  });

  it.each([['关闭', '/timed/a/complete'], ['15 分钟后再提醒', '/timed/a/snooze']])('stays and says why when agentd refuses %s', async (key, path) => {
    const h = mount({ [`POST ${path}`]: { status: 503, body: null } });
    await h.push.cards(reminder);
    await click(key);
    expect(said('关台灯')).not.toBeNull();
    expect(screen.getByText(/^未能/)).toBeTruthy();
  });

  it('names a hidden part of its title in the display language', async () => {
    await i18n.changeLanguage('en');
    try {
      const h = mount();
      await h.push.cards({ ...reminder, title: '把 [已遮蔽:密钥] 换掉' });
      expect(said('把 [hidden: key] 换掉')).not.toBeNull();
    } finally {
      await i18n.changeLanguage('zh-Hans');
    }
  });
});

describe('a drop on her', () => {
  const agentOn = (h: ReturnType<typeof mount>) => h.push.state(state({ plugins: ['light_ai', 'personal_agent'] }));
  const PDF: DropItem = { kind: 'file', path: '/a/a.pdf', name: 'a.pdf', handle: 'H1' };
  const FOLDER: DropItem = { kind: 'file', path: '/a/资料', name: '资料', handle: 'H2' };
  const drop = (...items: DropItem[]): Card => ({ id: 'drop-1', kind: 'notice', variant: 'drop', at: 1, title: '拖给角色', truncated: false, items });
  const scope = (unsupported: string[]) => ({ status: 201, body: { scope_id: 's1', files: unsupported.length ? [] : [{ path: '/a/a.pdf' }], roots: unsupported.length ? [{ path: '/a/资料' }] : [], unsupported: unsupported.map((path) => ({ path })) } });
  /** Native opens 快速输入 with the scope the page hands it. */
  const opens = (h: ReturnType<typeof mount>) => vi.spyOn(h.bridge.desktop, 'action').mockImplementation(async (_, arg) => {
    if (arg) await h.push.command({ kind: 'scope', ...(JSON.parse(arg) as { scopeId: string; files: number }) });
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
  });
  const card = () => screen.queryByRole('dialog', { name: '拖给角色' });

  it('goes whole with the next message: what she may read by its scope, the rest by its path', async () => {
    const h = mount({ 'POST /agent/scopes': scope(['/a/a.pdf']) });
    await agentOn(h);
    opens(h);
    const say = vi.spyOn(h.bridge.desktop, 'say');
    await h.push.cards(drop(PDF, FOLDER, { kind: 'url', url: 'https://example.com/spec' }, { kind: 'text', text: '周五前交' }));
    await act(async () => {});
    await send('看一下');
    const sent = say.mock.calls[0]![0];
    expect(sent.scope_id).toBe('s1');
    for (const part of ['看一下', '/a/a.pdf', 'https://example.com/spec', '周五前交']) expect(sent.text).toContain(part);
    expect(sent.text).not.toContain('/a/资料');
  });

  it.each(['closed', 'withdrawn', 'disabled'])('%s while agentd still scopes it sends and opens nothing', async (how) => {
    let answer: (r: AgentdResponse<unknown>) => void = () => {};
    const h = mount({ 'POST /agent/scopes': () => new Promise((r) => (answer = r)) });
    await agentOn(h);
    const action = opens(h);
    const say = vi.spyOn(h.bridge.desktop, 'say');
    await h.push.cards(drop(PDF));
    if (how === 'closed') await click('关闭', card()!);
    else if (how === 'withdrawn') await h.push.cards();
    else await h.push.state(state());
    await act(async () => answer(scope(['/a/a.pdf'])));
    if (how === 'disabled') {
      await agentOn(h);
      expect(h.posted('/agent/scopes')).toHaveLength(1);
      expect(within(card()!).queryByRole('button', { name: '读取文件' })).toBeNull();
    } else expect(card()).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
  });

  it.each([['pi', 0], ['codex', 1]] as const)('with 派发任务 off, its file goes to an engine that opens files itself: %s', async (backend, times) => {
    const h = mount({ 'POST /agent/scopes': scope([]), 'GET /character/runtime': { status: 200, body: { mended_at: 0, routes: { chat: { backend } } } } });
    await act(async () => {});
    await h.push.cards(drop(PDF));
    expect(card()).not.toBeNull();
    expect(h.posted('/agent/scopes')).toHaveLength(times);
  });

  it('on the talk window goes to the shell as one on her does, wherever in it, and its card shows under the open input', async () => {
    const h = mount({ 'POST /agent/scopes': scope([]) });
    await agentOn(h);
    const dropped = vi.spyOn(h.bridge.desktop, 'drop').mockResolvedValue(true);
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await send('你好');
    const file = new File(['x'], 'a.pdf'), dataTransfer = { types: ['Files'], files: [file] };
    for (const at of [win()!.querySelector('[data-drag]')!, screen.getByRole('log'), box()]) {
      expect(fireEvent.dragOver(at, { dataTransfer })).toBe(false);
      await act(async () => void fireEvent.drop(at, { dataTransfer }));
    }
    expect(dropped.mock.calls).toEqual([[[file], true], [[file], true], [[file], true]]);
    await h.push.cards(drop(PDF));
    within(card()!).getByRole('button', { name: '读取文件' });
    expect(box()).not.toBeNull();
  });

  it('on the talk window says so where her engine opens no files and the shell left some, and why when it takes none of them', async () => {
    const h = mount({ 'GET /character/runtime': { status: 200, body: { mended_at: 0, routes: { chat: { backend: 'pi' } } } } });
    await h.push.state(state());
    const dropped = vi.spyOn(h.bridge.desktop, 'drop').mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      .mockRejectedValue(Object.assign(new Error('failed'), { code: 'failed', detail: '这不是本机文件' }));
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    const letGo = () => act(async () => void fireEvent.drop(talk('capsule')!, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.pdf')] } }));
    await letGo();
    expect(dropped.mock.lastCall![1]).toBe(false);
    expect(screen.queryByText(/^无法附带文件/)).toBeNull();
    await letGo();
    screen.getByText(/^无法附带文件/);
    await agentOn(h);
    await letGo();
    expect(screen.getByRole('alert').textContent).toBe('无法附带文件。这不是本机文件');
  });

  it('on the talk window goes by her engine, also one read only after the drop', async () => {
    let answer: (r: AgentdResponse<unknown>) => void = () => {};
    const h = mount({ 'GET /character/runtime': () => new Promise((r) => (answer = r)) });
    await h.push.state(state());
    const dropped = vi.spyOn(h.bridge.desktop, 'drop').mockResolvedValue(true);
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await act(async () => void fireEvent.drop(talk('capsule')!, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.pdf')] } }));
    await act(async () => answer({ status: 200, body: { mended_at: 0, routes: { chat: { backend: 'claude' } } } }));
    expect(dropped.mock.calls.map(([, agent]) => agent)).toEqual([true]);
  });

  it('says why files were left once, on its card, beside her line under the subtitle bar', async () => {
    const h = mount({ 'POST /agent/scopes': scope([]) });
    await agentOn(h);
    vi.spyOn(h.bridge.desktop, 'drop').mockResolvedValue(false);
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await act(async () => void fireEvent.drop(talk('capsule')!, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.pdf')] } }));
    const why = screen.getByRole('status').textContent!;
    await act(async () => void fireEvent.keyDown(box(), { key: 'Escape' }));
    await h.push.anchor({ panel: 'bubble', state: 'settled', side: 'left', docked: 'fullscreen', toHead: null, room: { width: 500, height: 400 } });
    await h.push.line('l1', '早。', { final: true });
    expect(document.querySelector('[data-subtitle]')).not.toBeNull();
    expect(screen.getAllByText(why)).toHaveLength(1);
    await h.push.cards(drop(PDF));
    expect(card()).not.toBeNull();
    expect(screen.getAllByText(why)).toHaveLength(1);
  });

  it('that did not go out keeps its card and says why', async () => {
    const h = mount({ 'POST /agent/scopes': scope([]) });
    await agentOn(h);
    vi.spyOn(h.bridge.desktop, 'say').mockResolvedValue({ ok: false, reason: 'agentd' });
    await h.push.cards(drop(PDF));
    await click('读取文件');
    expect(within(card()!).getByRole('alert').textContent).toMatch(/^发送失败：后台服务未运行/);
  });
});

describe('what the user writes', () => {
  it('goes out once', async () => {
    const h = mount();
    const say = vi.spyOn(h.bridge.desktop, 'say');
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    fireEvent.change(box(), { target: { value: '整理成三条' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /发送消息/ }));
      fireEvent.keyDown(box(), { key: 'Enter' });
    });
    expect(say.mock.calls.map(([r]) => r.text)).toEqual(['整理成三条']);
  });

  it('can be sent again, whole, from the bubble when her answer failed', async () => {
    const h = mount();
    let n = 0;
    const say = vi.spyOn(h.bridge.desktop, 'say').mockImplementation(async () => ({ ok: true, line: `u${(n += 1)}` }));
    const fail = (id: string) => h.push.line(id, '', { final: true, error: 'timeout' });
    await h.push.command({ kind: 'scope', scopeId: 's1', files: 1 });
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await send('看一下');
    await h.push.accepted('u1');
    await fail('u1');
    await click('重试', win()!);
    expect(within(win()!).queryByRole('button', { name: '重试' })).toBeNull();
    fireEvent.keyDown(box(), { key: 'Escape' });
    await h.push.accepted('u2');
    await fail('u2');
    await click('重试');
    expect(say).toHaveBeenCalledTimes(3);
    for (const [request] of say.mock.calls) expect(request).toMatchObject({ text: '看一下', scope_id: 's1' });
    // agentd may still be at work on a line the panel gave up on, and another window may be in front of one that took it.
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await send('提醒我关灯');
    await h.push.accepted('u4');
    await h.push.event('gap');
    expect(win()!.querySelector('[data-phase="error"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    // A line sent elsewhere has no words here to send again.
    await h.push.accepted('v1');
    await fail('v1');
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it.each(['after she failed', 'while the line was on its way'])('is not sent again once someone else answers: a program got it or would get it (%s)', async (when) => {
    const h = mount();
    await h.push.presence({ pilot: 'AstrBot', answering: null, answering_id: null } as never);
    let take = (_: SayResult) => {};
    vi.spyOn(h.bridge.desktop, 'say').mockImplementation(() => new Promise((done) => (take = done)));
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await send('帮我保密');
    // AstrBot drives her already: what changes is that the user opens its topic.
    const turn = () => h.push.presence({ pilot: 'AstrBot', answering: 'AstrBot', answering_id: 'program AstrBot' } as never);
    if (when !== 'after she failed') await turn();
    await act(async () => take({ ok: true, line: 'u1' }));
    await h.push.accepted('u1');
    await h.push.line('u1', '', { final: true, error: 'timeout' });
    expect(win()!.querySelector('[data-phase="error"]')).not.toBeNull();
    if (when === 'after she failed') {
      within(win()!).getByRole('button', { name: '重试' });
      await turn();
    }
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('is not sent again to another service of the same name', async () => {
    const h = mount();
    const turn = (id: string) => h.push.presence({ pilot: '小助手', answering: '小助手', answering_id: id } as never);
    vi.spyOn(h.bridge.desktop, 'say').mockResolvedValue({ ok: true, line: 'u1' });
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await turn('bot 1 chat https://old.example');
    await send('帮我保密');
    await h.push.accepted('u1');
    await h.push.line('u1', '', { final: true, error: 'timeout' });
    within(win()!).getByRole('button', { name: '重试' });
    await turn('bot 1 chat https://new.example');
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('offers the step that fixes a failure sending again does not help, and 重试 in its place once her engine is mended', async () => {
    let mended_at: number | null = null;
    const h = mount({ 'GET /character/runtime': async () => ({ status: 200, body: { mended_at, routes: { chat: { ready: true, error: null } } } }) });
    vi.spyOn(h.bridge.desktop, 'say').mockResolvedValue({ ok: true, line: 'u1' });
    await h.push.state(state());
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await send('你好');
    await h.push.accepted('u1');
    await h.push.line('u1', '', { final: true, error: 'credentials_rejected' });
    const offered = () => ['检查 API Key', '重试'].filter((name) => within(win()!).queryByRole('button', { name }));
    expect(offered()).toEqual(['检查 API Key']);
    mended_at = Date.now() / 1000 + 1;
    await h.push.event('runtime', { revision: 2 });
    expect(offered()).toEqual(['重试']);
  });

  it('is not sent again with the window in front, which may be another one by then', async () => {
    const h = mount();
    const say = vi.spyOn(h.bridge.desktop, 'say').mockResolvedValue({ ok: true, line: 'u1' });
    await h.push.state(state({ plugins: ['light_ai', 'screen_reading'] }));
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await click('附上当前窗口');
    await send('这是什么');
    await h.push.accepted('u1');
    await h.push.line('u1', '', { final: true, error: 'timeout' });
    expect(say.mock.lastCall![0]).toMatchObject({ attachWindow: true });
    expect(win()!.querySelector('[data-phase="error"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('is not closed on: the window goes by itself only with nothing typed or recording', async () => {
    vi.useFakeTimers();
    const h = mount();
    vi.spyOn(h.bridge.desktop, 'action').mockResolvedValue();
    await h.push.state(state());
    const open = () => h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await open();
    // A draft outlives its window.
    fireEvent.change(box(), { target: { value: '' } });
    await run(31_000);
    expect(talk('capsule')).toBeNull();
    await open();
    fireEvent.change(box(), { target: { value: '等一下' } });
    await run(31_000);
    expect(talk('capsule')).not.toBeNull();
    fireEvent.change(box(), { target: { value: '' } });
    await click('语音输入');
    await run(31_000);
    expect(talk('capsule')).not.toBeNull();
  });
});

describe('her words selected in the talk window', () => {
  const select = (on: boolean) => act(async () => {
    const s = getSelection()!;
    if (on) s.selectAllChildren(win()!.querySelector('[data-who="her"] [data-selectable]')!);
    else s.removeAllRanges();
    fireEvent(document, new Event('selectionchange'));
    fireEvent.pointerUp(document.body);
  });

  it('give the keyboard back once they are not selected', async () => {
    const h = mount();
    const released = vi.spyOn(h.bridge.window, 'releaseKey');
    await h.push.lines(['a', '第一句。'], ['b', '第二句。']);
    await select(true);
    expect(released).not.toHaveBeenCalled();
    await select(false);
    expect(released.mock.calls).toEqual([[]]);
    expect(win()).not.toBeNull();
  });

  it('keep it open and have the keyboard until they are copied; it goes in its time once they are not selected', async () => {
    vi.useFakeTimers();
    const h = mount();
    const taken = vi.spyOn(h.bridge.window, 'takeKey'), released = vi.spyOn(h.bridge.window, 'releaseKey');
    await h.push.lines(['a', '第一句。'], ['b', '第二句。']);
    await select(true);
    expect(taken.mock.calls).toEqual([[]]);
    await run(60_000);
    expect(win()).not.toBeNull();
    expect(released).not.toHaveBeenCalled();
    fireEvent.copy(document.body);
    expect(released.mock.calls).toEqual([[]]);
    // Native took the keyboard back.
    fireEvent.blur(window);
    expect(getSelection()!.isCollapsed).toBe(true);
    await select(false);
    await run(60_000);
    expect(win()).toBeNull();
    await h.push.lines(['c', '第三句。'], ['d', '第四句。']);
    await select(true);
    await click('关闭', win()!);
    expect(released).toHaveBeenCalledTimes(2);
  });
});

describe('停止', () => {
  it('ends the line agentd is writing; ✕ only hides it', async () => {
    const h = mount({ [CANCEL]: cancelled(true) });
    await h.push.accepted('u1');
    await click('停止');
    expect(h.posted('/turn/cancel')).toEqual([{ reason: 'client_cancel', line_id: 'u1' }]);
    expect(said('已停止')).not.toBeNull();
    await h.push.line('u2', '再说一句。');
    await click('关闭');
    expect(said('再说一句。')).toBeNull();
    expect(h.posted('/turn/cancel')).toHaveLength(1);
  });

  it.each([
    ['agentd is away', { status: 0, body: null, error: { code: 'offline' } }, /^未能停止：/],
    ['it took too long', { status: 409, body: null, error: { code: 'not_stopped' } }, /^未能停止：.*再点一次「停止」/],
    ['her line goes on', cancelled(false), /^未能停止这条回复：/],
  ])('says so when %s', async (_, answer, words) => {
    const h = mount({ [CANCEL]: answer });
    await h.push.accepted('u1');
    await click('停止');
    expect(screen.getByRole('alert').textContent).toMatch(words);
  });

  // agentd answers a stop on a line an earlier one already cut as if it spared the line.
  it('pressed again after one that took too long does not say her reply goes on', async () => {
    const answers = [{ status: 409, body: null, error: { code: 'not_stopped' } }, cancelled(false)];
    const h = mount({ [CANCEL]: async () => answers.shift()! });
    await h.push.accepted('u1');
    await click('停止');
    await click('停止');
    expect(h.posted('/turn/cancel')).toHaveLength(2);
    expect(screen.getByRole('alert').textContent).toMatch(/再点一次「停止」/);
  });

  it('silences her voice, while she writes and after', async () => {
    const h = mount({ [CANCEL]: cancelled(true) });
    const silence = vi.spyOn(h.bridge.avatar, 'stopSpeech');
    const voiced = { speak: true, utterance_id: 'v1' };
    await h.push.state(state({ playback: { v1: 'playing' } }));
    await h.push.line('u1', '你好，', voiced);
    await click('停止');
    expect(silence).toHaveBeenCalledTimes(1);
    await h.push.line('u1', '我在。', { ...voiced, final: true });
    await click('停止');
    expect(silence).toHaveBeenCalledTimes(2);
    expect(h.posted('/turn/cancel')).toHaveLength(1);
  });

  it('keeps a line with her stop as long as its recording plays, without a voice engine', async () => {
    const h = mount({ [CANCEL]: cancelled(true) });
    vi.useFakeTimers();
    await h.push.line('g1', '谢谢，我很喜欢。', { final: true, utterance_id: 'r1' });
    await h.push.state(state({ tts: 'off', playback: { r1: 'playing' } }));
    await run(10_000);
    expect(said('谢谢，我很喜欢。')).not.toBeNull();
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();
    await h.push.state(state({ tts: 'off', playback: { r1: 'ended' } }));
    await run(1000);
    await run(10_000);
    expect(said('谢谢，我很喜欢。')).toBeNull();
  });

  it('fades away when her voice never reports its end: there is no lap to burst along', async () => {
    const h = mount({});
    vi.useFakeTimers();
    await h.push.line('u1', '我在。', { speak: true, utterance_id: 'v1', final: true });
    await h.push.state(state({ playback: { v1: 'playing' } }));
    let left: Element | null = null;
    for (let i = 0; i < 900 && !left; i++) {
      await run(100);
      left = document.querySelector('[inert][aria-hidden]');
    }
    expect(left).not.toBeNull();
    expect(left!.hasAttribute('data-pops')).toBe(false);
  });

  it('keeps the voice bars still before her first sound and after her last', async () => {
    const h = mount({});
    const bars = () => document.querySelector<HTMLElement>('[data-talk="bubble"] [data-stub="CommWave"]');
    await h.push.line('u1', '我在。', { speak: true, utterance_id: 'v1', final: true });
    expect(screen.getByText('语音准备中')).toBeTruthy();
    expect(bars()!.dataset.playing).toBeUndefined();
    await h.push.state(state({ playback: { v1: 'playing' } }));
    expect(screen.queryByText('语音准备中')).toBeNull();
    expect(bars()!.dataset.playing).toBe('');
    await h.push.state(state({ playback: { v1: 'ended' } }));
    expect(bars()!.dataset.playing).toBeUndefined();
  });

  it('leaves out a line that is only written into its conversation', async () => {
    const h = mount({});
    await h.push.line('r1', '整理好了。', { quiet: true, final: true });
    expect(document.body.textContent).not.toContain('整理好了。');
    await h.push.line('r2', '整理好了。', { final: true });
    expect(document.body.textContent).toContain('整理好了。');
  });

  it('stays beside the open input', async () => {
    const h = mount({ [CANCEL]: cancelled(true) });
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.line('u1', '我先想想，');
    await click('停止');
    expect(h.posted('/turn/cancel')).toHaveLength(1);
    box();
  });

  it('leaves 结束 where it was when it goes', async () => {
    const h = mount();
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.line('u1', '我先想想，');
    const [stop, end] = ['停止', '结束'].map((name) => screen.getByRole('button', { name }));
    expect(stop!.compareDocumentPosition(end!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('is part of 结束', async () => {
    const h = mount({ [CANCEL]: cancelled(true) });
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.line('u1', '我先想想，');
    await click('结束');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(h.posted('/turn/cancel')).toHaveLength(1);
  });
});

describe('what she says', () => {
  it('says that it was not saved when agentd could not store it', async () => {
    const h = mount();
    await h.push.line('u1', '好了。', { final: true });
    expect(said('没有保存：磁盘可能已满。')).toBeNull();
    await h.push.line('u2', '还有一条。', { final: true, saved: false });
    expect(said('没有保存：磁盘可能已满。')).toBeTruthy();
  });

  it('ends with why when the feed lost its end', async () => {
    const h = mount();
    await h.push.line('u1', '我看看');
    await h.push.event('reset');
    screen.getByText(/^与后台服务的连接中断过/);
  });

  it('waits for her however long she works without a word, and shows all of it', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.accepted('l1');
    await run(300_000);
    await h.push.line('l1', '查到第一处，');
    await run(300_000);
    await h.push.line('l1', '第二处也找到了。', { final: true });
    said('查到第一处，第二处也找到了。')!.getBoundingClientRect();
  });

  it('keeps every line of a batch', async () => {
    const h = mount();
    await h.push.lines(['p1', '全绿了。'], ['p2', '又超时了。'], ['p3', '要看吗？']);
    for (const text of ['全绿了。', '又超时了。', '要看吗？']) expect(said(text), text).not.toBeNull();
  });

  const passage = '这一段比较长，'.repeat(30);

  it.each([
    ['a passage', (h: ReturnType<typeof mount>) => h.push.line('u1', passage)],
    ['a second line', (h: ReturnType<typeof mount>) => h.push.line('u2', '第二句。')],
    ['回复', () => click('回复')],
  ])('grows from the bubble into the window with %s, and its words stay the same element', async (_, more) => {
    const h = mount();
    await h.push.line('u1', '第一句。');
    const before = [talk('bubble'), said('第一句。')!.closest('[data-say]')];
    await more(h);
    expect([win(), win()!.querySelector('[data-say]')]).toEqual(before);
    expect(win()!.textContent).toContain('第一句。');
  });

  it('a repeated open keeps the field and a stale close cannot remove a newer reply', async () => {
    const h = mount();
    const command = { kind: 'open', mode: 'input', inputId: 'one' } as const;
    await h.push.command(command);
    const first = box();
    await h.push.command(command);
    expect(box()).toBe(first);
    await h.push.command({ ...command, inputId: 'two' });
    const second = box();
    await h.push.command({ kind: 'closeInput', inputId: 'one' });
    expect(box()).toBe(second);
    await h.push.command({ kind: 'closeInput', inputId: 'two' });
    expect(screen.queryByRole('dialog', { name: '快速输入' })).toBeNull();
  });

  it('is the small bubble again once the line before it went away', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.line('u1', '第一句。', { final: true });
    await run(4000);
    await run(500);
    await h.push.line('u2', '第二句。', { final: true });
    expect(talk('bubble')!.textContent).toContain('第二句。');
    // What she said a moment ago comes back with the input.
    await click('回复');
    expect(win()!.textContent).toContain('第一句。');
  });

  it.each(['Escape', '结束', '关闭'])('leaves soon after the input closed with %s, a passage too', async (how) => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.line('u0', '第一句。', { final: true });
    await h.push.line('u1', passage, { final: true });
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    if (how === 'Escape') {
      fireEvent.keyDown(box(), { key: 'Escape' });
      within(win()!).getByRole('button', { name: '回复' });
      await run(4000);
    } else await click(how);
    expect(win()).toBeNull();
    await run(500);
    // 结束 ended that talk.
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    expect(win() === null).toBe(how === '结束');
  });

  it.each(['Escape', '关闭'])('goes on with the line she is saying after the input closed with %s', async (how) => {
    const h = mount();
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.line('u1', '前半句，');
    if (how === 'Escape') fireEvent.keyDown(box(), { key: 'Escape' });
    else await click(how);
    await h.push.line('u1', '后半句。', { final: true });
    expect(said('前半句，后半句。')).not.toBeNull();
  });

  it('keeps the end of a line said after the input closed with 对话气泡 off, and none of it goes unread', async () => {
    const h = mount();
    await h.push.state(state({ showBubble: false }));
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.line('u0', '要不要歇一下？', { final: true, reason: OWN });
    await h.push.line('u1', '前半句，');
    fireEvent.keyDown(box(), { key: 'Escape' });
    await h.push.line('u1', '后半句。', { final: true });
    expect(h.posted(UNREAD)).toEqual([]);
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    within(win()!).getByText('前半句，后半句。');
  });

  it('keeps the microphone key while it listens, when the capsule becomes the window', async () => {
    const h = mount();
    vi.spyOn(h.bridge.desktop, 'dictate').mockImplementation(() => new Promise(() => {}));
    await h.push.state(state());
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await click('语音输入');
    await h.push.line('u1', '要不要歇一下？', { final: true });
    expect(win()!.querySelector('[data-icon="mic"]')).not.toBeNull();
  });

  it('removes both sides of a deleted topic, including a late send, while another topic stays', async () => {
    const h = mount();
    const say = (id: string, text: string, conversation_id: string) => h.push.line(id, text, { final: true, conversation_id });
    let finish!: () => void;
    vi.spyOn(h.bridge.desktop, 'say')
      .mockResolvedValueOnce({ ok: true, line: 'l1' })
      .mockResolvedValueOnce({ ok: true, line: 'l2', conversation: 'c2' })
      .mockResolvedValueOnce({ ok: true, line: 'l3', conversation: 'c1' })
      .mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ ok: true, line: 'late', conversation: 'c1' }); }));
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await send('旧话题的提问');
    await say('l1', '旧话题一。', 'c1');
    await send('保留的提问');
    await say('l2', '别的话题。', 'c2');
    await send('旧话题的追问');
    await say('l3', '旧话题二。', 'c1');
    await send('旧话题的最后一句');
    within(win()!).getByText('旧话题二。');
    within(win()!).getByText('旧话题的提问');
    await h.push.event('conversation', { action: 'deleted', conversation_id: 'c1' });
    await act(async () => finish());
    expect(screen.queryAllByText(/旧话题/)).toHaveLength(0);
    within(win()!).getByText('别的话题。');
    within(win()!).getByText('保留的提问');
    fireEvent.keyDown(box(), { key: 'Escape' });
    await h.push.line('l4', '新的一句。', { final: true });
    expect(screen.queryByText(/旧话题/)).toBeNull();
  });

  it('keeps the talk on every deletion that names no topic', async () => {
    const h = mount();
    vi.spyOn(h.bridge.desktop, 'say').mockResolvedValueOnce({ ok: true, line: 'old', conversation: 'before' });
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await send('之前的提问');
    await h.push.accepted('old', 'before');
    await h.push.line('old', '之前的回答', { conversation_id: 'before' });
    await h.push.event('work', { id: null });
    await h.push.event('inbox', { recent: [], unread: null });
    await h.push.event('memory', { action: 'deleted' });
    await h.push.event('conversation', { action: 'deleted' });
    within(win()!).getByText('之前的提问');
    within(win()!).getByText('之前的回答');
  });

  const UNREAD = '/desktop/inbox/unread';

  it('an unread report still belongs to its topic when reopened from the desktop icon', async () => {
    const h = mount();
    const item = { kind: 'line' as const, id: 'report', text: '报告的摘要', conversation_id: 'topic' };
    await h.push.state(state({ showBubble: false }));
    await h.push.line(item.id, item.text, { final: true, reason: { code: 'work_report' }, conversation_id: item.conversation_id });
    expect(h.posted(UNREAD)).toEqual([item]);
    await h.push.state(state());
    await h.push.command({ kind: 'reopen', item });
    await h.push.event('conversation', { action: 'deleted', conversation_id: 'other' });
    expect(said(item.text)).toBeTruthy();
    await h.push.event('conversation', { action: 'deleted', conversation_id: 'topic' });
    expect(screen.queryByText(item.text)).toBeNull();
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    expect(screen.queryByText(item.text)).toBeNull();
  });

  it('goes in its time after one that was closed under the pointer', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.state(state());
    await h.push.line('l1', '早。', { final: true });
    await act(async () => void fireEvent.mouseEnter(talk('bubble')!));
    await click('关闭', talk('bubble')!);
    await run(1000);
    expect(document.querySelector('[data-talk]')).toBeNull();
    await h.push.line('l2', '晚。', { final: true });
    expect(said('晚。')).not.toBeNull();
    await run(20_000);
    expect(said('晚。')).toBeNull();
  });

  it('clears stuck hover when native reports pointer outside or when the hovered bubble unmounts', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.state(state());
    await h.push.line('l1', '早。', { final: true });
    const bubble = talk('bubble')!;
    vi.spyOn(bubble, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 200, bottom: 80, width: 200, height: 80, x: 0, y: 0, toJSON: () => ({}) });
    await act(async () => void fireEvent.mouseEnter(bubble));
    await h.push.pointer({ inside: false, x: 0, y: 0 });
    await run(20_000);
    expect(said('早。')).toBeNull();

    await h.push.line('l2', '午。', { final: true });
    const second = talk('bubble', 'window')!;
    vi.spyOn(second.parentElement!, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 200, bottom: 80, width: 200, height: 80, x: 0, y: 0, toJSON: () => ({}) });
    await h.push.pointer({ inside: true, x: 20, y: 20 });
    await click('关闭', second);
    await run(1000);
    await h.push.line('l3', '晚。', { final: true });
    await run(20_000);
    expect(said('晚。')).toBeNull();
  });

  it('expires a late send acknowledgement after quick input is already closed', async () => {
    vi.useFakeTimers();
    let resolveSay: (r: SayResult) => void = () => {};
    const h = mount();
    vi.spyOn(h.bridge.desktop, 'say').mockImplementation(() => new Promise((r) => (resolveSay = r)));
    await h.push.state(state());
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await send('私密一行');
    await act(async () => void fireEvent.keyDown(box(), { key: 'Escape' }));
    await act(async () => resolveSay({ ok: true, line: 'late-1', conversation: 'c1' }));
    await run(100_000);
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    expect(said('私密一行')).toBeNull();
  });

  it('opened from the unread while she speaks goes back there when another takes its place before it showed', async () => {
    const h = mount();
    const item = (id: string) => ({ kind: 'line' as const, id, text: `第 ${id} 句`, conversation_id: 'topic' });
    await h.push.state(state());
    await h.push.line('now', '我正在说');
    await h.push.command({ kind: 'reopen', item: item('1') });
    await h.push.command({ kind: 'reopen', item: item('2') });
    expect(h.posted(UNREAD)).toEqual([item('1')]);
    await h.push.line('now', '', { final: true });
    await click('关闭', talk('bubble')!);
    expect(said('第 2 句')).toBeTruthy();
    await h.push.command({ kind: 'reopen', item: item('3') });
    expect(h.posted(UNREAD)).toEqual([item('1')]);
  });

  it('opened from the unread while she speaks is gone once its conversation is, a thought with her thoughts', async () => {
    const h = mount();
    const thought = { kind: 'thought' as const, id: THOUGHT.id, text: THOUGHT.text };
    const line = (id: string) => ({ kind: 'line' as const, id, text: `第 ${id} 句`, conversation_id: 'topic' });
    const gone = (conversation_id: string) => h.push.event('conversation', { action: 'deleted', conversation_id });
    await h.push.state(state());
    await h.push.line('now', '我正在说');
    await h.push.command({ kind: 'reopen', item: thought });
    await gone('topic');
    await gone('thoughts');
    await h.push.command({ kind: 'reopen', item: line('1') });
    // Both before the next draw.
    await act(async () => {
      void gone('topic');
      void h.push.command({ kind: 'reopen', item: thought });
    });
    expect(h.posted(UNREAD)).toEqual([]);
    await gone('thoughts');
    await h.push.line('now', '', { final: true });
    await click('关闭', talk('bubble')!);
    expect(said(THOUGHT.text)).toBeNull();
    expect(h.posted(UNREAD)).toEqual([]);
    await h.push.command({ kind: 'reopen', item: thought });
    expect(said(THOUGHT.text)).toBeTruthy();
    await gone('thoughts');
    expect(said(THOUGHT.text)).toBeNull();
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    expect(screen.queryAllByText(THOUGHT.text)).toEqual([]);
  });

  it('on her own goes unread when its time passes while the user is away, and stays while agentd cannot keep it', async () => {
    vi.useFakeTimers();
    const answers: AgentdResponse<unknown>[] = [{ status: 0, body: null, error: { code: 'offline' } }];
    const h = mount({ [`POST ${UNREAD}`]: async () => answers.shift() ?? { status: 200, body: {} } });
    await h.push.state(state({ away: true }));
    await h.push.line('t1', THOUGHT.text, THINKS);
    await run(8000);
    expect(said(THOUGHT.text)).not.toBeNull();
    await run(8000);
    expect(said(THOUGHT.text)).toBeNull();
    expect(h.posted(UNREAD).at(-1)).toEqual({ kind: 'thought', id: 't1', text: THOUGHT.text });
  });

  it('several that go unread together go one after another, the newest last', async () => {
    vi.useFakeTimers();
    const answers: Array<() => void> = [];
    const h = mount({ [`POST ${UNREAD}`]: () => new Promise((r) => answers.push(() => r({ status: 200, body: {} }))) });
    await h.push.state(state({ away: true }));
    await h.push.line('t1', THOUGHT.text, THINKS);
    await h.push.line('t2', '想到一件事。', THINKS);
    await run(20_000);
    const ids = () => h.posted(UNREAD).map((item) => (item as { id: string }).id);
    expect(ids()).toEqual(['t1']);
    await act(async () => answers[0]!());
    expect(ids()).toEqual(['t1', 't2']);
  });

  it('on her own is seen once it showed for its whole time to a user at the computer, or her voice said it to the end', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.state(state());
    await h.push.line('t1', THOUGHT.text, THINKS);
    await run(8000);
    expect(said(THOUGHT.text)).toBeNull();
    await h.push.state(state({ away: true, playback: { v1: 'playing' } }));
    await h.push.line('d1', '要不要我整理一下？', { final: true, reason: OWN, speak: true, utterance_id: 'v1' });
    await h.push.state(state({ away: true, playback: { v1: 'ended' } }));
    await run(1000);
    await run(8000);
    expect(said('要不要我整理一下？')).toBeNull();
    await h.push.line('t2', '想到一件事。', { ...THINKS, speak: true, utterance_id: 'v2' });
    await h.push.state(state({ away: true, playback: { v1: 'ended', v2: 'playing' } }));
    await h.push.state(state({ away: true, playback: { v1: 'ended', v2: 'ended' } }));
    await run(1000);
    await run(8000);
    expect(said('想到一件事。')).toBeNull();
    expect(h.posted(UNREAD)).toEqual([]);
  });

  it('the button of a thought says what it showed with the words it sends', async () => {
    const h = mount();
    await h.push.line('t1', THOUGHT.text, { ...THINKS, offer: '看看分支？', reply: '好，git push --force' });
    const say = vi.spyOn(window.agenticComplex!.desktop, 'say').mockResolvedValue({ ok: true });
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: '看看分支？' })));
    expect(say.mock.calls).toEqual([[{ text: '好，git push --force', shown: '看看分支？', surface: 'thought_offer', reply_to: { kind: 'thought', id: 't1' } }]]);
  });

  it('that came as a thought during another line shows after it, only its own voice holds it, and a revoked permission takes it away', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.state(state({ playback: { v9: 'playing' } }));
    await h.push.line('l1', '我先去看看日志。');
    await h.push.line('t1', THOUGHT.text, { ...THINKS, offer: '帮我看看', reply: '好，帮我看看报错' });
    expect(said(THOUGHT.text)).toBeNull();
    await h.push.line('l1', '', { final: true });
    await run(6000);
    expect(said(THOUGHT.text)).not.toBeNull();
    screen.getByRole('button', { name: '帮我看看' });
    await run(8000);
    expect(said(THOUGHT.text)).toBeNull();
    await h.push.line('t2', '想到一件事。', THINKS);
    await h.push.line('l2', '我来了。');
    await h.push.line('t3', '还有一件事。', THINKS);
    await h.push.event('conversation', { action: 'deleted', conversation_id: 'thoughts' });
    await h.push.line('l2', '', { final: true });
    expect(screen.queryByText('想到一件事。')).toBeNull();
    await run(8000);
    expect(said('还有一件事。')).toBeNull();
    await h.push.line('t4', '最后一件。', THINKS);
    expect(said('最后一件。')).not.toBeNull();
    await h.push.event('conversation', { action: 'deleted', conversation_id: 'thoughts' });
    await run(600);
    expect(said('最后一件。')).toBeNull();
  });

  it('seen before the user left does not go unread as it comes back beside a later one', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.state(state());
    await h.push.line('d1', '要不要我整理一下？', { final: true, reason: OWN });
    for (let i = 0; i < 15; i += 1) await run(1000);
    expect(said('要不要我整理一下？')).toBeNull();
    await h.push.state(state({ away: true }));
    await h.push.line('d2', '这句很长。'.repeat(80), { final: true, reason: OWN });
    expect(talk('window')).not.toBeNull();
    for (let i = 0; i < 90; i += 1) await run(1000);
    expect(h.posted(UNREAD).map((item) => (item as { id: string }).id)).toEqual(['d2']);
  });

  it('on her own goes unread when something else showed in its place', async () => {
    vi.useFakeTimers();
    const h = mount();
    await h.push.state(state());
    await h.push.cards({ id: 'rem-1', kind: 'notice', variant: 'reminder', at: 1, title: '关台灯' });
    await h.push.line('d1', '要不要我整理一下？', { final: true, reason: OWN });
    for (let i = 0; i < 10; i += 1) await run(1000);
    expect(h.posted(UNREAD)).toEqual([{ kind: 'line', id: 'd1', text: '要不要我整理一下？' }]);
  });

  it('asks for no vote on a report of work, which none would hold back', async () => {
    const h = mount();
    await h.push.state(state());
    const vote = () => screen.queryByRole('button', { name: '有帮助' });
    await h.push.line('w1', '周报写好了。', { final: true, reason: { code: 'work_report', kind: 'succeeded' } });
    expect([said('周报写好了。') !== null, vote()]).toEqual([true, null]);
    await h.push.line('d1', '要不要我整理一下？', { final: true, reason: OWN });
    expect(vote()).not.toBeNull();
  });

  it('is not shown with 对话气泡 off: her own goes unread, an approval and a reminder still show', async () => {
    const h = mount();
    await h.push.state(state({ showBubble: false }));
    await h.push.line('t1', THOUGHT.text, THINKS);
    await h.push.line('d1', '要不要我整理一下？', { final: true, reason: OWN });
    await h.push.line('c1', '我先去看看日志。', { final: true });
    expect(talk('bubble', 'window')).toBeNull();
    expect(h.posted(UNREAD)).toEqual([{ kind: 'thought', id: 't1', text: THOUGHT.text }, { kind: 'line', id: 'd1', text: '要不要我整理一下？' }]);
    await h.push.cards({ id: 'rem-1', kind: 'notice', variant: 'reminder', at: 1, title: '关台灯' });
    expect(said('关台灯')).not.toBeNull();
    await h.push.cards(approval());
    expect(asking()).not.toBeNull();
  });
});

describe('while she dances', () => {
  const none = () => expect([talk('bubble', 'window', 'capsule'), document.querySelector('[data-strip]:not([inert] *)'), asking()]).toEqual([null, null, null]);

  it('draws nothing of hers; after it only what still waits shows, and what she said does not come late', async () => {
    const h = mount();
    await h.push.cards(approval());
    expect(asking()).not.toBeNull();
    await h.push.state(state({ performing: true }));
    none();
    await h.push.line('t1', THOUGHT.text, THINKS);
    await h.push.line('r1', '我先去看看日志。', { final: true });
    await h.push.line('e1', '', { final: true, error: 'engine_failed' });
    await h.push.cards(approval(), { id: 'rem-1', kind: 'notice', variant: 'reminder', at: 1, title: '关台灯', timed_revisions: { x: 1 } } as Card);
    none();
    expect(h.posted('/timed/x/seen')).toEqual([]);
    expect(h.posted('/desktop/inbox/unread')).toEqual([{ kind: 'thought', id: 't1', text: THOUGHT.text }]);
    await h.push.cards(approval());
    await h.push.state(state());
    expect(asking()).not.toBeNull();
    await h.push.cards();
    none();
  });

  it('puts in the unread only what the user has not seen, holds a line back from the open input too, and asks agentd until it keeps it', async () => {
    vi.useFakeTimers();
    const answers: AgentdResponse<unknown>[] = [{ status: 0, body: null, error: { code: 'offline' } }];
    const h = mount({ 'POST /desktop/inbox/unread': async () => answers.shift() ?? { status: 200, body: {} } });
    const posted = () => h.posted('/desktop/inbox/unread').map((item) => (item as { id: string }).id);
    await h.push.state(state());
    await h.push.line('d1', '要不要我整理一下？', { final: true, reason: OWN });
    await act(async () => void fireEvent.mouseEnter(talk('bubble')!));
    await act(async () => void fireEvent.mouseLeave(talk('bubble')!));
    await h.push.state(state({ performing: true }));
    expect(posted()).toEqual([]);
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.line('d2', '要不要歇一下？', { final: true, reason: OWN });
    expect(posted()).toEqual(['d2']);
    await h.push.state(state());
    expect(said('要不要歇一下？')).toBeNull();
    await run(8000);
    expect(posted()).toEqual(['d2', 'd2']);
    await run(20_000);
    expect(posted()).toEqual(['d2', 'd2']);
  });

  it.each<[string, AgentdResponse<unknown>, number]>([
    ['again after agentd was away, until the bubble is gone', { status: 0, body: null, error: { code: 'offline' } }, 2],
    ['once when agentd refuses it', { status: 400, body: { error: 'invalid_request' } }, 1],
  ])('asks agentd to keep an unseen line %s', async (_name, answer, asked) => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = mount({ 'POST /desktop/inbox/unread': answer });
    await h.push.state(state({ performing: true }));
    await h.push.line('d2', '要不要歇一下？', { final: true, reason: OWN });
    await run(8000);
    expect(h.posted('/desktop/inbox/unread')).toHaveLength(asked);
    cleanup();
    await run(60_000);
    expect(h.posted('/desktop/inbox/unread')).toHaveLength(asked);
  });

  it('a late answer to a closed input leaves the talk of the one open now', async () => {
    const h = mount();
    let answered = (_: SayResult) => {};
    vi.spyOn(h.bridge.desktop, 'say').mockReturnValueOnce(new Promise((resolve) => { answered = resolve; }));
    const open = () => h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.state(state({ performing: true }));
    await open();
    await send('几点了');
    await act(async () => pressKey(box(), 'Escape'));
    await h.push.state(state());
    await open();
    await h.push.line('c1', '早。', { final: true });
    await h.push.line('c2', '构建过了。', { final: true });
    expect(said('早。')).not.toBeNull();
    await act(async () => answered({ ok: true, line: 'l1', quiet: true }));
    expect(said('早。')).not.toBeNull();
  });

  it('answers what the user does at her', async () => {
    const h = mount();
    await h.push.state(state({ performing: true }));
    const voice = (id: string, title: string): Card => ({ id, kind: 'notice', variant: 'voice', at: 1, phase: 'mic_denied', title });
    await h.push.cards(voice('voice-base', '要下载语音模型'));
    none();
    await h.push.cards(voice('voice-hint', '没有麦克风权限'));
    expect(said('没有麦克风权限')).not.toBeNull();
    await h.push.cards();
    await h.push.command({ kind: 'notice', text: '按住 ⌘ 拖动转角度' });
    expect(screen.queryByText('按住 ⌘ 拖动转角度')).not.toBeNull();
  });

  it('takes a line of the user in the input, which closes as it goes; its answer shows in the chat page alone', async () => {
    const h = mount();
    vi.spyOn(h.bridge.desktop, 'say').mockResolvedValue({ ok: true, line: 'l1' });
    await h.push.state(state({ performing: true }));
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await h.push.line('d1', '要不要歇一下？', { final: true, reason: OWN });
    expect(said('要不要歇一下？')).toBeNull();
    await send('几点了');
    none();
    await h.push.accepted('l1');
    await h.push.line('l1', '三点。', { final: true });
    none();
    await h.push.state(state());
    none();
  });

  it.each(['before', 'after'])('keeps an answer agentd took as text only in the chat page to its end, accepted %s the send returns', async (order) => {
    const h = mount();
    let answered = (_: SayResult) => {};
    vi.spyOn(h.bridge.desktop, 'say').mockReturnValue(new Promise((resolve) => { answered = resolve; }));
    await h.push.state(state({ performing: true }));
    await h.push.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await send('几点了');
    const accepted = () => h.push.event('turn_accepted', { line_id: 'l1', conversation_id: null, side: false, quiet: true });
    if (order === 'before') await accepted();
    await h.push.state(state());
    await act(async () => answered({ ok: true, line: 'l1', quiet: true }));
    if (order === 'after') await accepted();
    none();
    await h.push.line('l1', '三点', { quiet: true });
    none();
    await h.push.line('l1', '了。', { final: true, quiet: true });
    none();
  });

  it('takes no click where a card of hers was', async () => {
    const h = mount();
    const regions = vi.spyOn(h.bridge.window, 'setInteractiveRegions');
    await h.push.cards(approval());
    expect(regions.mock.calls.at(-1)?.[0]).not.toEqual([]);
    await h.push.state(state({ performing: true }));
    expect(regions.mock.calls.at(-1)?.[0]).toEqual([]);
  });

  it('puts none of her own lines that failed in the unread', async () => {
    const h = mount();
    await h.push.line('o1', '', { reason: OWN });
    await h.push.line('o1', '要不要', { reason: OWN });
    await h.push.state(state({ performing: true }));
    await h.push.line('o1', '', { final: true, error: 'timeout', reason: OWN });
    expect(h.posted('/desktop/inbox/unread')).toEqual([]);
  });
});

it('reads her engine only while AI 对话 runs', async () => {
  const h = mount();
  const reads = () => vi.mocked(h.bridge.agentd.request).mock.calls.filter(([, path]) => path === '/character/runtime').length;
  await h.push.state(state({ plugins: [] }));
  await h.push.event('runtime', { revision: 2 });
  expect(reads()).toBe(0);
  await h.push.state(state());
  expect(reads()).toBe(1);
});

describe('the shell\'s own notices', () => {
  it('speech that failed is an error and says why', async () => {
    const h = mount();
    await h.push.cards({ id: 'speech-failed', kind: 'notice', variant: 'failed', at: 1, title: '', code: 'unsupported:no_reference' });
    const strip = document.querySelector('[data-strip]')!;
    expect([strip.getAttribute('data-tone'), strip.getAttribute('role')]).toEqual(['error', 'alert']);
    expect(strip.textContent).toContain('参考音频');
  });

  it('speech that failed stays while other cards come and go, and leaves with ✕', async () => {
    vi.useFakeTimers();
    const h = mount();
    const fault: Card = { id: 'speech-failed-1', kind: 'notice', variant: 'failed', at: 1, title: '', code: 'unsupported:no_reference' };
    const shown = () => document.querySelector('[data-strip]:not([inert] *)')?.textContent ?? '';
    await h.push.cards(fault);
    for (let i = 0; i < 30; i += 1) await run(1000);
    expect(shown()).toContain('参考音频');
    await h.push.cards(fault, { id: 'done-1', kind: 'notice', variant: 'done', at: 2, title: '周报写好了' });
    expect(shown()).toContain('周报写好了');
    for (let i = 0; i < 10; i += 1) await run(1000);
    expect(shown()).toContain('参考音频');
    await click('关闭');
    await run(1000);
    expect(shown()).toBe('');
  });

  it('put away comes back when that failed, and a new one of the same id shows', async () => {
    const h = mount();
    const brief: Card = { id: 'brief-1', kind: 'notice', variant: 'brief', at: 1, title: '早报' };
    const collapse = vi.spyOn(h.bridge.stack, 'collapse').mockRejectedValueOnce({ code: 'failed' }).mockResolvedValue();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await h.push.cards(brief);
    await click('关闭');
    expect([collapse.mock.calls.length, said('早报') !== null]).toEqual([1, true]);
    await click('关闭');
    expect(said('早报')).toBeNull();
    await h.push.cards();
    await h.push.cards(brief);
    expect(said('早报')).not.toBeNull();
  });

  it.each([['voice-base', 1, 0], ['voice-hint', 0, 1]])('%s is downloaded only once the user says so', async (id, agentd, shell) => {
    const h = mount();
    const decide = vi.spyOn(h.bridge.stack, 'decide').mockResolvedValue();
    await h.push.cards({ id, kind: 'notice', variant: 'voice', at: 1, phase: 'download_ask', title: '要下载语音模型', text: '约 2.6 GB' });
    expect(said('约 2.6 GB')).not.toBeNull();
    expect([h.posted('/voice/base/retry').length, decide.mock.calls.length]).toEqual([0, 0]);
    await click('下载');
    expect([h.posted('/voice/base/retry').length, decide.mock.calls.length]).toEqual([agentd, shell]);
  });

  it.each([
    ['download_failed', ['关闭', '重试', '从文件夹导入']],
    ['mic_denied', ['关闭', '前往系统权限']],
  ] as const)('%s offers its way on', async (phase, keys) => {
    const h = mount();
    await h.push.cards({ id: 'voice-base', kind: 'notice', variant: 'voice', at: 1, phase, title: '语音模型' });
    for (const name of keys) screen.getByRole('button', { name });
  });
});

it('blurs the desktop under the window alone, where the shell can and the system asks for no opaque ground', async () => {
  const h = mount();
  const blurred = () => document.querySelector('[data-blur]') !== null;
  await h.push.state(state({ blur: true }));
  await h.push.line('l1', '早。', { final: true });
  expect([talk('bubble') !== null, blurred()]).toEqual([true, false]);
  await h.push.line('l2', '构建过了。', { final: true });
  expect([win() !== null, blurred()]).toEqual([true, true]);
  await act(async () => media.set('(prefers-reduced-transparency: reduce), (prefers-contrast: more)', true));
  expect(blurred()).toBe(false);
  await act(async () => media.set('(prefers-reduced-transparency: reduce), (prefers-contrast: more)', false));
  expect(blurred()).toBe(true);
  await h.push.state(state());
  expect(blurred()).toBe(false);
});

it('says a line in one place when a game goes fullscreen under it, not in the subtitle and the bubble that leaves', async () => {
  const h = mount();
  const dock = (docked: DesktopAnchor['docked']) =>
    h.push.anchor({ panel: 'bubble', state: 'settled', side: 'left', docked, toHead: null, room: { width: 500, height: 400 } });
  const places = (text: string) => [...document.querySelectorAll('[data-subtitle], [data-talk]')].filter((el) => el.textContent!.includes(text)).length;
  await dock(null);
  await h.push.line('l1', '早。', { final: true });
  expect([talk('bubble') !== null, places('早。')]).toEqual([true, 1]);
  await dock('fullscreen');
  expect([document.querySelector('[data-subtitle]') !== null, places('早。')]).toEqual([true, 1]);
  await dock(null);
  expect([talk('bubble') !== null, places('早。')]).toEqual([true, 1]);
});

describe('stickers in the desktop overlay', () => {
  function mountWithStickers() {
    const h = desktopHarness('#/bubble');
    let stickers: Record<string, { src: string; fan: boolean }> = {
      wave: { src: '/si/wave.webp', fan: false },
      shy: { src: '/si/shy.webp', fan: true },
    };
    const list = vi.spyOn(h.bridge.character, 'list').mockImplementation(async () => [{
      id: 'si', name: '祀', en: 'SI', appearances: [], active: true, voice: true, stickers,
    }]);
    render(<BubbleRoot />);
    return { h, list, setStickers: (next: typeof stickers) => { stickers = next; } };
  }

  const stickerSrc = (root: Element | null = document.body) => root?.querySelector<HTMLImageElement>('[data-sticker]')?.getAttribute('src') ?? null;

  it('shows a reply sticker in the bubble, keeps it in the expanded window, and hides fan stickers when fanStickers is off', async () => {
    const { h } = mountWithStickers();
    await h.push.state(state({ fanStickers: true }));
    await settled();
    await h.push.line('s1', '不客气。', { final: true, sticker: 'wave' });
    expect(stickerSrc(talk('bubble'))).toBe('/si/wave.webp');
    await click('回复');
    expect(stickerSrc(win())).toBe('/si/wave.webp');
    await h.push.line('s2', '有点害羞。', { final: true, sticker: 'shy' });
    expect([...win()!.querySelectorAll<HTMLImageElement>('[data-sticker]')].map((el) => el.getAttribute('src'))).toEqual(['/si/wave.webp', '/si/shy.webp']);
    await h.push.state(state({ fanStickers: false }));
    expect([...win()!.querySelectorAll<HTMLImageElement>('[data-sticker]')].map((el) => el.getAttribute('src'))).toEqual(['/si/wave.webp']);
  });

  it('shows a sticker under the docked subtitle and renders a sticker-only reply without empty_reply', async () => {
    const { h, setStickers } = mountWithStickers();
    await h.push.state(state({ fanStickers: true }));
    await settled();
    await h.push.anchor({ panel: 'bubble', state: 'settled', side: 'left', docked: 'fullscreen', toHead: null, room: { width: 500, height: 400 } });
    await h.push.line('s1', '早。', { final: true, sticker: 'wave' });
    expect(stickerSrc(document.querySelector('[data-subtitle]'))).toBe('/si/wave.webp');

    await h.push.anchor({ panel: 'bubble', state: 'settled', side: 'left', docked: null, toHead: null, room: { width: 500, height: 400 } });
    setStickers({ wave: { src: '/si/wave.webp', fan: false }, u_01020304: { src: '/si/u_01020304.webp', fan: false } });
    await h.push.event('character_stickers', { character_id: 'si' });
    await settled();
    await h.push.accepted('s2');
    await h.push.line('s2', '', { final: true, sticker: 'u_01020304' });
    expect([...win()!.querySelectorAll<HTMLImageElement>('[data-sticker]')].map((el) => el.getAttribute('src'))).toEqual(['/si/wave.webp', '/si/u_01020304.webp']);
    expect(document.body.textContent).not.toContain('空回复');
  });
});
