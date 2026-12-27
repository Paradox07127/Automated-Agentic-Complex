// The real panel in a hidden Electron window: approvals, stop, the microphone and the end reach agentd as the user meant them.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Rectangle } from 'electron';
import { launchPanel, NO_PANEL, type PanelDriver } from './collaboration-panel-harness.ts';
import { sleep, until } from './wait.ts';

/** The bar's window at rest: a card of 420 × 42 with clear room round it. A display scaled by a fraction gives it up to 3 px more on Windows; `open` measures it. */
const REST = { width: 448, height: 72 };
let rest: { width: number; height: number } | null = null;
const options = { skip: NO_PANEL };
let panel: PanelDriver;
before(async () => { if (!NO_PANEL) panel = await launchPanel(); });
after(async () => { await panel?.close(); });

interface Frame { frame: Rectangle; mask: Rectangle }
const frame = () => panel.send<Frame>({ op: 'frame' });
const page = <T = unknown>(js: string) => panel.send<T>({ op: 'eval', js });
const bottom = (r: Rectangle) => r.y + r.height;
async function sized(what: string, ok: (r: Rectangle) => boolean): Promise<Rectangle> {
  let last: Rectangle | null = null;
  assert.ok(await until(3, async () => ok(last = (await frame()).frame)), `${what}: ${JSON.stringify(last)}`);
  return last!;
}
const resting = (what: string) => sized(what, r => rest ? r.width === rest.width && r.height === rest.height
  : [r.width - REST.width, r.height - REST.height].every(d => d >= 0 && d <= (process.platform === 'win32' ? 3 : 0)));
async function open() {
  assert.equal(await panel.send({ op: 'show' }), true);
  await panel.send({ op: 'state', state: { receiving: true } });
  const at = await resting('opens at rest');
  rest ??= { width: at.width, height: at.height };
  return at;
}
const shown = (selector: string) => page<boolean>(`!!document.querySelector(${JSON.stringify(selector)})?.offsetParent`);
/** The page draws what the shell last sent: a control comes a moment after what brings it. */
const there = (selector: string) => until(3, () => shown(selector));
/** While she acts the bar is a pill; a click on its words brings the field. */
async function unfold() {
  await until(3, async () => await shown('#request') || await shown('button#status'));
  if (!await shown('#request')) await click('button#status');
  await there('#request');
}
async function type(text: string) {
  await unfold();
  await page(`(() => { const i = document.querySelector('#request'); i.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(i, ${JSON.stringify(text)});
    i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
}
async function click(selector: string) {
  await there(selector);
  await page(`document.querySelector(${JSON.stringify(selector)}).click()`);
}
const phases = async () => (await panel.send<{ path: string; body?: { phase?: string } }[]>({ op: 'posts' }))
  .map(p => p.body?.phase ?? p.path);
async function posted(phase: string) {
  assert.ok(await until(3, async () => (await phases()).includes(phase)), `${phase} reached agentd: ${await phases()}`);
}
/** The row's parts that are cut short or reach past its padding. */
const CUT = `[...document.querySelectorAll('main *')].filter(e => e.offsetParent && e.offsetWidth > 1 && !e.matches('textarea, [data-stub=Icon], #summary, #reply, #end, #end *, [aria-hidden]') &&
  (e.scrollWidth > e.clientWidth && getComputedStyle(e).overflowX !== 'visible' || e.getBoundingClientRect().right > innerWidth - 14)).map(e => e.id || e.className || e.tagName)`;
const status = () => page<string>(`document.querySelector('#status, #reply')?.textContent ?? ''`);

test('a review card grows the bar, keeps its mask, and approve or decline return it to rest', options, async () => {
  for (const choice of ['#approve', '#decline']) {
    const rest = await open();
    const before = (await frame()).mask;
    await panel.send({ op: 'notice', code: 'review', request: { token: 'r1', label: '将以下请求交给实时桌面协作？\n打开 example.com' } });
    const grown = await sized('review', r => r.height > rest!.height);
    assert.equal(bottom(grown), bottom(rest));
    assert.deepEqual((await frame()).mask, before, 'the privacy mask does not move with the card');
    assert.equal(await shown('#review'), true);
    await click(choice);
    await posted(choice === '#approve' ? 'confirm' : 'decline');
    assert.ok(await until(3, async () => !await shown('#review')), 'after ' + choice + ' ' + await status());
    await panel.send({ op: 'notice', code: 'ready' });
    assert.deepEqual(await resting('after ' + choice), rest);
  }
});

test('a card and an answer name a masked address in the language of the display, and the text to change keeps its mark', options, async () => {
  const text = (selector: string) => page<string>(`(e => e?.value ?? e?.textContent ?? '')(document.querySelector('${selector}'))`);
  assert.equal(await panel.send({ op: 'show', language: 'en' }), true);
  await panel.send({ op: 'notice', code: 'review', request: { token: 'r1', label: 'Send to [已遮蔽:邮箱 1]', proposal: 'To [已遮蔽:邮箱]' } });
  assert.ok(await until(3, async () => await text('#summary') === 'Send to [hidden: email 1]'), await text('#summary'));
  assert.equal(await text('#proposal'), 'To [已遮蔽:邮箱]');
  await click('#decline');
  await type('who wrote it');
  await click('#send');
  await posted('text');
  const { request_id } = (await panel.send<{ body?: { phase?: string; request_id?: string } }[]>({ op: 'posts' })).findLast(p => p.body?.phase === 'text')!.body!;
  await panel.send({ op: 'notice', code: 'answer', request: { token: request_id!, label: 'From [已遮蔽:邮箱]' } });
  assert.ok(await until(3, async () => await text('#reply') === 'From [hidden: email]'), await text('#reply'));
});

test('words not sent when the session ended by itself are in the bar again after the restart', options, async () => {
  await open();
  await type('把合计填上');
  await panel.send({ op: 'show', standby: true });
  assert.ok(await until(3, () => shown('#restart')));
  await open();
  assert.ok(await there('#request'), 'the restarted bar shows the input');
  assert.equal(await page(`document.querySelector('#request').value`), '把合计填上');
  await type('');
});

test('a review or manual card that comes while the user records shows once the recording ends', options, async () => {
  for (const [code, selector] of [['review', '#review'], ['manual', '#manual']]) {
    await open();
    await panel.send({ op: 'hold', phase: 'draft_begin' });
    const before = (await phases()).length;
    await click('#mic');
    assert.ok(await until(3, async () => (await phases()).slice(before).includes('draft_begin')));
    await panel.send({ op: 'notice', code, request: { token: 'r-' + code, label: '将以下请求交给实时桌面协作？' } });
    assert.equal(await shown('#request'), true, code + ' waits for the recording');
    // The stub microphone fails the draft.
    await panel.send({ op: 'release', phase: 'draft_begin' });
    assert.ok(await until(3, () => shown(selector)), code + ' shows after the recording');
    assert.equal(await shown('#request'), false);
    await click(code === 'review' ? '#decline' : '#dismiss');
  }
});

test('while she acts the bar is a pill with the stop control; a click brings the field, which folds away again when left empty', options, async () => {
  const width = () => page<number>(`document.querySelector('[data-solid]').offsetWidth`);
  await open();
  assert.equal(await width(), 420);
  await panel.send({ op: 'notice', code: 'acting', request: { token: 'p1', label: '正在填写「城市」' } });
  assert.ok(await until(3, async () => !await shown('#request') && await width() < 330), String(await width()));
  assert.equal(await shown('#interrupt'), true);
  const steps = '✓ 点了「保存并继续」 · 点了「填写报名信息」 · 点了「提交给审核人」';
  await panel.send({ op: 'notice', code: 'acting', request: { token: 'p1', label: steps } });
  assert.ok(await until(3, async () => await status() === steps));
  assert.deepEqual(await page(CUT), [], 'the newest step is last and stays in view');
  await click('button#status');
  assert.ok(await until(3, () => shown('#request')), 'the field is there');
  await page(`document.querySelector('#request').focus()`);
  await type('备注写靠窗');
  await page(`document.querySelector('#request').blur()`);
  await sleep(900);
  assert.equal(await shown('#request'), true, 'a draft keeps the field');
  await type('');
  await page(`document.querySelector('#request')?.blur()`);
  assert.ok(await until(3, async () => !await shown('#request')), 'left empty it is a pill again');
  await panel.send({ op: 'notice', code: 'ready' });
  await resting('her work ended');
});

test('an answer given while she acts stands whole above her step, in the pill and beside the field', options, async () => {
  const answer = '审核在左边第二个，旁边是保存。点它会先弹出一张确认单，你可以在那里改城市和备注，也可以直接退回去，表里填过的内容都会留着。';
  const read = () => page<string[]>(`['#reply', '#status'].map(s => document.querySelector(s)?.textContent ?? '')`);
  const whole = () => page<boolean>(`(() => { const e = document.querySelector('#reply'); return e.scrollHeight <= e.clientHeight && e.scrollWidth <= e.clientWidth; })()`);
  await open();
  await panel.send({ op: 'notice', code: 'acting', request: { token: 'p2', label: `${answer}\n✓ 城市 · 电话` } });
  assert.ok(await until(3, async () => (await read())[1] === '✓ 城市 · 电话'), JSON.stringify(await read()));
  assert.equal((await read())[0], answer);
  assert.equal(await shown('#request'), false, 'still the pill');
  assert.equal(await whole(), true);
  await sized('the window grew with it', r => r.height > rest!.height);
  assert.deepEqual(await page(CUT), []);
  await click('button#status');
  assert.ok(await there('#request'));
  assert.deepEqual(await read(), [answer, '✓ 城市 · 电话']);
  await panel.send({ op: 'notice', code: 'acting', request: { token: 'p2', label: `${answer}\n` } });
  assert.ok(await until(3, async () => (await read())[1] === '处理中'), 'no step yet');
  assert.equal((await read())[0], answer);
  await panel.send({ op: 'notice', code: 'ready' });
});

test('the bar makes way for the control she acts on, lets her click through meanwhile, and goes back afterwards', options, async () => {
  const card = () => panel.send<Rectangle>({ op: 'card' });
  await open();
  await until(3, async () => await card() !== null);
  const home = (await frame()).frame, at = await card();
  // Chromium reports fractional CSS pixels at scales such as 175%.
  assert.deepEqual([Math.round(at.width), Math.round(at.height)], [420, 42]);
  const target = { x: at.x + 100, y: at.y + 10, width: 90, height: 24 };
  await panel.send({ op: 'state', state: { phase: 'acting' } });
  await panel.send({ op: 'way', targets: [target] });
  assert.equal(await panel.send({ op: 'through' }), true, 'at once, before it has moved');
  assert.ok(await until(3, async () => { const c = await card(); return c.y + c.height <= target.y || c.y >= target.y + target.height || c.x >= target.x + target.width || c.x + c.width <= target.x; }));
  await panel.send({ op: 'way', targets: [] });
  await sleep(300);
  assert.notDeepEqual((await frame()).frame, home, 'it stays aside between two steps');
  await panel.send({ op: 'state', state: { phase: 'sharing' } });
  assert.ok(await until(3, async () => JSON.stringify((await frame()).frame) === JSON.stringify(home)), JSON.stringify([await frame(), home]));
});

test('a dragged bar stays where the user put it, also after a card grew it, and the next one opens there', options, async () => {
  const at = await open();
  await panel.send({ op: 'drag', x: -60, y: -90 });
  await panel.send({ op: 'notice', code: 'review', request: { token: 'd1', label: '打开 example.com？' } });
  await sized('review', r => r.height > at.height);
  await panel.send({ op: 'notice', code: 'ready' });
  const put = await resting('after the card');
  assert.deepEqual([put.x, put.y], [at.x - 60, at.y - 90]);
  const next = await open();
  assert.deepEqual([next.x, next.y], [put.x, put.y]);
});

test('while she acts beside a draft Esc twice stops her and neither ends nor loses the draft', options, async () => {
  const esc = () => page(`void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await open();
  const before = (await phases()).length;
  await panel.send({ op: 'notice', code: 'acting', request: { token: 't2', label: '正在打开浏览器' } });
  assert.ok(await until(3, () => shown('#interrupt')), 'the stop control shows');
  await type('顺便整理成表格');
  await esc();
  await esc();
  await sleep(150);
  assert.equal((await phases()).slice(before).includes('end'), false, 'the collaboration goes on');
  assert.equal(await page(`document.querySelector('#request').value`), '顺便整理成表格', 'the draft stays');
  await posted('interrupt');
  await type('');
});

test('stop stays in reach while she acts and the user records or is refused, and goes when her work ends', options, async () => {
  await panel.send({ op: 'mic', open: true });
  try {
    await open();
    const acting = { op: 'notice', code: 'acting', request: { token: 'busy', label: '正在填写' } } as const;
    await panel.send(acting);
    assert.ok(await until(3, () => shown('#interrupt')));
    await unfold();
    await page(`document.querySelector('#mic').click()`);
    assert.ok(await until(3, () => page<boolean>(`document.querySelector('#mic').getAttribute('aria-pressed') === 'true'`)));
    assert.equal(await shown('#interrupt'), true, 'while the user records');
    assert.deepEqual(await page(CUT), [], 'nothing is cut');
    await panel.send(acting);
    assert.equal(await shown('#interrupt'), true, 'after a later step');
    await click('#cancel');
    assert.equal(await shown('#interrupt'), true, 'after the recording is dropped');
    await panel.send({ op: 'answer', phase: 'text', status: 409 });
    await type('顺便整理成表格');
    await click('#send');
    await posted('text');
    assert.ok(await until(3, async () => await status() === '未能提交，请重试' && !await page(`!!document.querySelector('#send')?.disabled`)), await status());
    assert.equal(await shown('#interrupt'), true, 'after a refused request');
    await panel.send({ op: 'notice', code: 'ready' });
    assert.ok(await until(3, async () => !await shown('#interrupt')), 'her work ended');
  } finally {
    await panel.send({ op: 'answer', phase: 'text', status: 200 });
    await panel.send({ op: 'mic', open: false });
    await type('');
  }
});

test('Esc twice in the bar stops her step while she acts and ends the collaboration when nothing runs; a review card takes the first Esc', options, async () => {
  // Ending destroys the page: press after this script has answered.
  const esc = () => page(`setTimeout(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), 0)`);
  await open();
  let before = (await phases()).length;
  const since = async () => (await phases()).slice(before);
  await panel.send({ op: 'notice', code: 'acting', request: { token: 't3', label: '正在打开浏览器' } });
  assert.ok(await until(3, () => shown('#interrupt')));
  await esc();
  assert.ok(await until(3, async () => await status() === '再按 Esc 停下'), await status());
  await esc();
  assert.ok(await until(3, async () => (await since()).length > 0));
  assert.deepEqual(await since(), ['interrupt']);

  // Her step ends between the two presses: the second one has nothing to stop, and never ends the collaboration.
  before = (await phases()).length;
  await panel.send({ op: 'notice', code: 'acting', request: { token: 't4', label: '正在打开浏览器' } });
  await until(3, () => shown('#interrupt'));
  await esc();
  assert.ok(await until(3, async () => await status() === '再按 Esc 停下'), await status());
  await panel.send({ op: 'notice', code: 'answer', request: { token: 'other', label: '好了' } });
  await until(3, async () => !await shown('#interrupt'));
  await esc();
  await sleep(300);
  assert.deepEqual(await since(), []);

  await panel.send({ op: 'notice', code: 'review', request: { token: 'r3', label: '打开 example.com？' } });
  assert.ok(await until(3, () => shown('#review')));
  await esc();
  await posted('decline');
  await panel.send({ op: 'notice', code: 'ready' });
  await resting('after the card');
  before = (await phases()).length;
  await esc();
  assert.ok(await until(3, async () => await status() === '再按 Esc 结束'), await status());
  await esc();
  assert.ok(await until(3, async () => (await since()).length > 0));
  assert.deepEqual(await since(), ['end']);
});

test('a draft agentd takes after collaboration paused opens no microphone; one asked for after it resumes does', options, async () => {
  const opened = async () => (await panel.send<string[]>({ op: 'helper' })).filter(m => m === 'mic.start').length;
  const count = async (phase: string) => (await phases()).filter(p => p === phase).length;
  const press = () => click('#mic');
  const listening = () => page<boolean>(`document.querySelector('#mic').getAttribute('aria-pressed') === 'true'`);
  const recording = () => shown('#meter');
  const begin = async () => {
    const begins = await count('draft_begin');
    await press();
    assert.ok(await until(3, async () => await count('draft_begin') > begins), 'draft_begin reached agentd');
  };
  await panel.send({ op: 'mic', open: true });
  try {
    await open();
    await panel.send({ op: 'hold', phase: 'draft_begin' });
    let before = await opened();
    await begin();
    await panel.send({ op: 'release', phase: 'draft_begin' });
    assert.equal(await opened(), before + 1, 'not paused, agentd\'s answer opens the microphone');
    assert.ok(await until(3, listening), 'the bar listens');

    await open();
    await panel.send({ op: 'hold', phase: 'draft_begin' });
    before = await opened();
    const discards = await count('draft_discard');
    await begin();
    await panel.send({ op: 'state', state: { phase: 'paused' }, release: 'draft_begin' });
    assert.equal(await opened(), before, 'the answer that comes after the pause opens no microphone');
    assert.ok(await until(3, async () => await status() === '已停止' && !await recording() && !await listening()), await status());
    assert.ok(await until(3, async () => await count('draft_discard') > discards), 'the bar drops its draft at agentd');
    assert.equal(await opened(), before);

    await panel.send({ op: 'state', state: { phase: 'sharing' } });
    await begin();
    assert.ok(await until(3, async () => await opened() === before + 1), 'after resuming, a new draft opens the microphone');
    assert.ok(await until(3, listening), 'the bar listens again');
  } finally {
    await panel.send({ op: 'mic', open: false });
  }
});

test('a text and an approval queued before a pause never reach agentd, not even after it resumes; unpaused they go in order', options, async () => {
  for (const pause of [false, true]) {
    await open();
    await panel.send({ op: 'notice', code: 'review', request: { token: 'q1', label: '打开 example.com？' } });
    assert.ok(await until(3, () => shown('#review')));
    await panel.send({ op: 'hold', phase: 'decline' });
    await click('#decline');
    await posted('decline');
    const before = (await phases()).length;
    await type('把这段发出去');
    await click('#send');
    await panel.send({ op: 'notice', code: 'review', request: { token: 'q2', label: '打开 example.org？' } });
    assert.ok(await until(3, () => shown('#review')));
    await click('#approve');
    if (pause) {
      await panel.send({ op: 'state', state: { phase: 'paused' }, release: 'decline' });
      await panel.send({ op: 'state', state: { phase: 'sharing' } });
      await sleep(200);
      assert.deepEqual((await phases()).slice(before), [], 'nothing queued before the pause is sent');
      assert.ok(await until(3, async () => await status() === '未能提交，请重试'), await status());
      assert.equal(await page(`document.querySelector('#request').value`), '把这段发出去', 'the text stays with the user');
    } else {
      await panel.send({ op: 'release', phase: 'decline' });
      assert.ok(await until(3, async () => (await phases()).slice(before).length === 2));
      assert.deepEqual((await phases()).slice(before), ['text', 'confirm']);
    }
  }
});

test('an end agentd does not take is sent once more and then stops sharing here; a taken end stops nothing here', options, async () => {
  const ends = async (from: number) => (await phases()).slice(from).filter(p => p === 'end' || p.startsWith('withdraw'));
  // End destroys the page: click after this script has answered.
  const end = () => page(`setTimeout(() => document.querySelector('#end button').click(), 0)`);
  await open();
  await panel.send({ op: 'answer', phase: 'end', status: 503 });
  let before = (await phases()).length;
  await end();
  assert.ok(await until(3, async () => (await ends(before)).includes('withdraw:panel_end_failed')), String(await ends(before)));
  await sleep(200);
  assert.deepEqual(await ends(before), ['end', 'end', 'withdraw:panel_end_failed']);
  await open();
  before = (await phases()).length;
  await panel.send({ op: 'hold', phase: 'end' });
  await end();
  assert.ok(await until(3, async () => (await ends(before)).includes('end')));
  await open();
  await panel.send({ op: 'release', phase: 'end' });
  assert.deepEqual(await ends(before), ['end'], 'the previous bar cannot withdraw the new one');
  await panel.send({ op: 'answer', phase: 'end', status: 200 });
  await open();
  before = (await phases()).length;
  await end();
  await posted('end');
  await sleep(200);
  assert.deepEqual(await ends(before), ['end']);
});

test('the bar\'s page reaches the shell by its two calls and nothing else, and no network', options, async () => {
  await open();
  assert.deepEqual(await page(`[typeof window.agenticComplex, Object.keys(window.collaboration).sort(), typeof require, typeof process]`),
    ['undefined', ['act', 'onView'], 'undefined', 'undefined']);
  assert.equal(await page(`fetch('https://example.com').then(() => 'reached', () => 'refused')`), 'refused');
});

test('the talk key goes to the bar as soon as it is there, and to chat once the session ended or the bar is gone', options, async () => {
  await open();
  assert.equal(await panel.send({ op: 'routes' }), true);
  await panel.send({ op: 'show', standby: true });
  assert.ok(await until(3, () => shown('#restart')));
  assert.equal(await panel.send({ op: 'routes' }), false);
  await page(`setTimeout(() => document.querySelector('#end button').click(), 0)`);
  assert.ok(await until(3, async () => await frame().then(f => f.frame === null)));
  assert.equal(await panel.send({ op: 'routes' }), false);
});

test('listening on, the microphone is closed while the cursor is in the field, and a later click elsewhere in the bar does not bring it back', options, async () => {
  const mic = () => page<string>(`document.querySelector('[data-mic]').dataset.mic`);
  await panel.send({ op: 'mic', open: true });
  await panel.send({ op: 'always', on: true });
  try {
    await open();
    await panel.send({ op: 'keyboard', on: true });
    assert.ok(await until(3, async () => await mic() === 'open'), await mic());
    await page(`document.querySelector('#request').focus()`);
    assert.ok(await until(3, async () => await mic() === 'waits'), await mic());
    await panel.send({ op: 'keyboard', on: false });
    assert.ok(await until(3, async () => await mic() === 'open'), await mic());
    await panel.send({ op: 'keyboard', on: true });
    await sleep(200);
    assert.equal(await mic(), 'open');
  } finally {
    await panel.send({ op: 'always', on: false });
    await panel.send({ op: 'mic', open: false });
  }
});

test('listening on, the bar shows an open, a waiting and a muted microphone, and a sentence goes out by itself', options, async () => {
  const mic = () => page<string>(`document.querySelector('[data-mic]').dataset.mic`);
  await panel.send({ op: 'mic', open: true });
  await panel.send({ op: 'always', on: true });
  try {
    await open();
    assert.ok(await until(3, async () => await mic() === 'open'), await mic());
    await panel.send({ op: 'speaks', on: true });
    assert.ok(await until(3, async () => await mic() === 'waits'), await mic());
    await panel.send({ op: 'speaks', on: false });
    assert.ok(await until(3, async () => await mic() === 'open'), await mic());
    await click('#mic');
    assert.ok(await until(3, async () => await mic() === 'muted'), await mic());
    await click('#mic');
    assert.ok(await until(3, async () => await mic() === 'open'), await mic());
    const before = (await phases()).length;
    await panel.send({ op: 'words', text: '把合计填上' });
    await panel.send({ op: 'heard', event: 'speech.started', data: { began_at: 0 } });
    await panel.send({ op: 'heard', event: 'mic.silence', data: { heard: true } });
    assert.ok(await until(3, async () => (await phases()).slice(before).includes('text')), await status());
  } finally {
    await panel.send({ op: 'always', on: false });
    await panel.send({ op: 'mic', open: false });
    await panel.send({ op: 'words', text: '' });
  }
});
