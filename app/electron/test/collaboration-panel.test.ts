// The real panel in a hidden Electron window: approvals, stop, the microphone and the end reach agentd as the user meant them.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Rectangle } from 'electron';
import { launchPanel, NO_PANEL, type PanelDriver } from './collaboration-panel-harness.ts';
import { sleep, until } from './wait.ts';

/** The bar's size at rest. A display scaled by a fraction gives it up to 3 px more on Windows; `open` measures it. */
const REST = { width: 420, height: 46 };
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
const type = (text: string) => page(`(() => { const i = document.querySelector('#request'); i.focus(); i.value = ${JSON.stringify(text)};
  i.dispatchEvent(new Event('input')); })()`);
const click = (selector: string) => page(`document.querySelector(${JSON.stringify(selector)}).click()`);
const phases = async () => (await panel.send<{ path: string; body?: { phase?: string } }[]>({ op: 'posts' }))
  .map(p => p.body?.phase ?? p.path);
async function posted(phase: string) {
  assert.ok(await until(3, async () => (await phases()).includes(phase)), `${phase} reached agentd: ${await phases()}`);
}
const shown = (selector: string) => page<boolean>(`!!document.querySelector(${JSON.stringify(selector)}).offsetParent`);
const status = () => page<string>(`document.querySelector('main>span').textContent`);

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
    assert.deepEqual(await resting('after ' + choice), rest);
  }
});

test('a review or manual card that comes while the user records shows once the recording ends', options, async () => {
  for (const [code, selector] of [['review', '#review'], ['manual', '#manual']]) {
    await open();
    // The page is busy when the card arrives, so the card lands after the press and before the stub microphone fails the draft.
    const pressed = page(`(() => { const until = performance.now() + 1500; while (performance.now() < until);
      document.querySelector('#mic').dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true })); })()`);
    await sleep(500);
    await panel.send({ op: 'notice', code, request: { token: 'r-' + code, label: '将以下请求交给实时桌面协作？' } });
    await pressed;
    await posted('draft_begin');
    assert.ok(await until(3, () => shown(selector)), code + ' shows after the recording');
    assert.equal(await shown('#request'), false);
    await click(code === 'review' ? '#decline' : '#dismiss');
  }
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
    await page(`document.querySelector('#mic').click()`);
    assert.ok(await until(3, () => page<boolean>(`document.querySelector('#mic').getAttribute('aria-pressed') === 'true'`)));
    assert.equal(await shown('#interrupt'), true, 'while the user records');
    assert.deepEqual(await page(`[...document.querySelectorAll('main>*,form>*')].filter(e => e.offsetParent && e.offsetWidth > 1 &&
      (e.scrollWidth > e.clientWidth || e.getBoundingClientRect().right > document.querySelector('main').getBoundingClientRect().right - 9.9)).map(e => e.id || e.tagName)`), [], 'nothing is cut');
    await panel.send(acting);
    assert.equal(await shown('#interrupt'), true, 'after a later step');
    await click('#cancel');
    assert.equal(await shown('#interrupt'), true, 'after the recording is dropped');
    await panel.send({ op: 'answer', phase: 'text', status: 409 });
    await type('顺便整理成表格');
    await click('#send');
    await posted('text');
    assert.ok(await until(3, async () => await status() !== '提交中' && !await page(`document.querySelector('#send').disabled`)), await status());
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
  const press = () => page(`document.querySelector('#mic').dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }))`);
  const lift = () => page(`document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }))`);
  const listening = () => page<boolean>(`document.querySelector('#mic').getAttribute('aria-pressed') === 'true'`);
  const recording = () => page<boolean>(`document.body.hasAttribute('data-recording')`);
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
    await lift();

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
    await lift();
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
  const end = () => page(`setTimeout(() => document.querySelector('#end').click(), 0)`);
  await open();
  await panel.send({ op: 'answer', phase: 'end', status: 503 });
  let before = (await phases()).length;
  await end();
  assert.ok(await until(3, async () => (await ends(before)).includes('withdraw:panel_end_failed')), String(await ends(before)));
  await sleep(200);
  assert.deepEqual(await ends(before), ['end', 'end', 'withdraw:panel_end_failed']);
  await panel.send({ op: 'answer', phase: 'end', status: 200 });
  await open();
  before = (await phases()).length;
  await end();
  await posted('end');
  await sleep(200);
  assert.deepEqual(await ends(before), ['end']);
});
