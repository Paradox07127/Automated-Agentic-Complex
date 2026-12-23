// Exercise user actions, private regions and long labels in a hidden Electron window.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { Rectangle } from 'electron';
import { launchPanel, NO_PANEL, type PanelDriver } from './collaboration-panel-harness.ts';
import { sleep, until } from './wait.ts';

const REST = { width: 420, height: 46 };
const TALLEST = 170;
const options = { skip: NO_PANEL };
let panel: PanelDriver;
before(async () => { if (!NO_PANEL) panel = await launchPanel(); });
after(async () => { await panel?.close(); });

interface Frame { frame: Rectangle; mask: Rectangle }
const frame = () => panel.send<Frame>({ op: 'frame' });
const page = <T = unknown>(js: string) => panel.send<T>({ op: 'eval', js });
const dot = () => page<string>(`document.querySelector('b').getAttribute('aria-label')`);
const bottom = (r: Rectangle) => r.y + r.height;
async function sized(what: string, ok: (r: Rectangle) => boolean): Promise<Rectangle> {
  let last: Rectangle | null = null;
  assert.ok(await until(3, async () => ok(last = (await frame()).frame)), `${what}: ${JSON.stringify(last)}`);
  return last!;
}
const resting = (what: string) => sized(what, r => r.width === REST.width && r.height === REST.height);
async function open(lang = 'zh-Hans', dictation = true) {
  assert.equal(await panel.send({ op: 'show', lang, dictation }), true);
  await panel.send({ op: 'state', state: { receiving: true } });
  return resting('opens at rest');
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
const LONG = '帮我看一下这个表格里第三列的数字为什么和上个月的汇总对不上，把差异列出来，再告诉我应该先改哪一行，最后把改好的结果写回原来的单元格里，'
  + '然后再检查一遍其他几列有没有同样的问题，有的话也一起改掉。';

// Every element inside its box: text that does not fit shows an ellipsis and carries its full text in title.
const OVERFLOW = `(() => {
  const main = document.querySelector('main'), box = main.getBoundingClientRect(), bad = [];
  for (const e of main.querySelectorAll('*')) {
    if (!(e instanceof HTMLElement) || !e.offsetParent) continue;
    const s = getComputedStyle(e), r = e.getBoundingClientRect(), name = e.id || e.tagName;
    if ((e.scrollWidth > e.clientWidth || e.scrollHeight > e.clientHeight) && !(s.textOverflow === 'ellipsis' && e.title === e.textContent))
      bad.push(name + ' ' + e.scrollWidth + '>' + e.clientWidth + ' ' + e.scrollHeight + '>' + e.clientHeight);
    if (r.left < box.left - .5 || r.right > box.right + .5 || r.top < box.top - .5 || r.bottom > box.bottom + .5) bad.push(name + ' outside');
  }
  return bad;
})()`;

const status = () => page<string>(`document.querySelector('main>span').textContent`);

test('a review card grows the bar, keeps its mask, and approve or decline return it to rest', options, async () => {
  for (const choice of ['#approve', '#decline']) {
    const rest = await open();
    const before = (await frame()).mask;
    await panel.send({ op: 'notice', code: 'review', request: { token: 'r1', label: '将以下请求交给实时桌面协作？\n打开 example.com' } });
    const grown = await sized('review', r => r.height > REST.height);
    assert.equal(bottom(grown), bottom(rest));
    assert.deepEqual((await frame()).mask, before, 'the privacy mask does not move with the card');
    assert.equal(await shown('#review'), true);
    await click(choice);
    await posted(choice === '#approve' ? 'confirm' : 'decline');
    assert.deepEqual(await resting('after ' + choice), rest);
  }
  await open();
  await panel.send({ op: 'notice', code: 'review', request: { token: 'r2', label: LONG + LONG, proposal: '改写后的文字' } });
  assert.equal((await sized('review with a proposal', r => r.height > REST.height)).height, TALLEST);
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

test('a reply takes a line above the row until the next request; send and Enter reach agentd, Shift+Enter does not', options, async () => {
  const rest = await open();
  await type('这个报错是什么意思？');
  assert.equal(await shown('#send'), true);
  await click('#send');
  await posted('text');
  const id = (await panel.send<{ body?: { phase?: string; request_id?: string } }[]>({ op: 'posts' }))
    .filter(p => p.body?.phase === 'text').at(-1)!.body!.request_id!;
  await panel.send({ op: 'notice', code: 'answer', request: { token: id, label: '这是权限错误：程序没有写入这个文件夹的权限。' } });
  const grown = await sized('reply', r => r.height > REST.height);
  assert.equal(bottom(grown), bottom(rest));
  assert.equal(await page(`document.querySelector('main>span').hasAttribute('data-reply')`), true);
  await type('下一问');
  const count = (await phases()).filter(p => p === 'text').length;
  await page(`document.querySelector('#request').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))`);
  assert.equal((await phases()).filter(p => p === 'text').length, count, 'Shift+Enter keeps the draft');
  await page(`document.querySelector('#request').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  assert.ok(await until(3, async () => (await phases()).filter(p => p === 'text').length === count + 1), 'Enter sends');
  assert.deepEqual(await resting('the next request replaces the reply'), rest);
});

test('while she acts the input stays enabled and focusable, and stop reaches agentd', options, async () => {
  await open();
  await panel.send({ op: 'notice', code: 'acting', request: { token: 't1', label: '正在打开浏览器' } });
  // The notice reaches the page over IPC after `send` returns.
  assert.ok(await until(3, () => shown('#interrupt')), 'the stop control shows');
  assert.deepEqual(await page(`(() => { const i = document.querySelector('#request'); i.focus();
    return [i.disabled, i.readOnly, document.activeElement === i]; })()`), [false, false, true]);
  await type('顺便整理成表格');
  assert.equal(await page(`(() => { const r = document.querySelector('#request').getBoundingClientRect(); return r.width >= 140; })()`), true);
  assert.deepEqual(await page(OVERFLOW), []);
  await resting('a short draft while acting stays at rest');
  await click('#interrupt');
  await posted('interrupt');
});

test('while she acts beside a draft, where the status line cannot show the hint, Esc twice neither ends nor loses the draft', options, async () => {
  const esc = () => page(`void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await open();
  const before = (await phases()).length;
  await panel.send({ op: 'notice', code: 'acting', request: { token: 't2', label: '正在打开浏览器' } });
  assert.ok(await until(3, () => shown('#interrupt')), 'the stop control shows');
  await type('顺便整理成表格');
  await esc();
  assert.notEqual(await status(), '再按 Esc 结束', 'no hint the user cannot see stands armed');
  await esc();
  await sleep(150);
  assert.equal((await phases()).slice(before).includes('end'), false, 'the collaboration goes on');
  assert.equal(await page(`document.querySelector('#request').value`), '顺便整理成表格', 'the draft stays');
  await click('#interrupt');
  await posted('interrupt');
  await type('');
});

test('typing after the Esc hint shows takes it back: the next Esc neither ends nor loses the draft', options, async () => {
  const esc = () => page(`void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await open();
  const before = (await phases()).length;
  await esc();
  assert.equal(await status(), '再按 Esc 结束', 'with no draft the whole hint shows');
  await type(LONG);
  await esc();
  await sleep(150);
  assert.equal((await phases()).slice(before).includes('end'), false, 'the collaboration goes on');
  assert.equal(await page(`document.querySelector('#request').value`), LONG, 'the draft stays');
  await type('');
});

test('hold-to-talk asks agentd for a draft and the stop button ends the session', options, async () => {
  await open();
  await page(`document.querySelector('#mic').dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }))`);
  await posted('draft_begin');
  await page(`document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }))`);
  await click('#end');
  await posted('end');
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

test('a bar without dictation shows no mic, and a draft it is asked for fails here without reaching agentd', options, async () => {
  await open('zh-Hans', false);
  assert.equal(await shown('#mic'), false);
  const before = (await phases()).length;
  await click('#mic');
  assert.ok(await until(3, async () => await status() === '识别不可用，请打字'), await status());
  assert.deepEqual((await phases()).slice(before).filter(p => p.startsWith('draft')), []);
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

test('no element clips or leaves its box at rest with any zh, en or ja status string', options, async () => {
  const special = new Set(['standby', 'dormant', 'waking', 'reconnecting', 'ready', 'review', 'manual', 'sent', 'acting', 'readingView', 'choosing',
    'lookingUp', 'readingResult', 'retryTool', 'responding']);
  for (const [lang, dir] of [['zh-Hans', 'zh-Hans'], ['en', 'en'], ['ja', 'ja']]) {
    const labels = JSON.parse(readFileSync(new URL(`../../../protocol/i18n/${dir}/appMain.json`, import.meta.url), 'utf8')).collaboration;
    await open(lang);
    assert.deepEqual(await page(OVERFLOW), [], lang + ' placeholder');
    for (const [code, text] of Object.entries(labels as Record<string, string>)) {
      if (special.has(code)) continue;
      await panel.send({ op: 'notice', code });
      let status: unknown;
      assert.ok(await until(3, async () => (status = await page(`document.querySelector('main>span').textContent`)) === text),
        `${code}: ${String(status)}`);
      assert.deepEqual(await page(OVERFLOW), [], `${lang} ${code}`);
    }
    for (const phase of ['dormant', 'waking', 'reconnecting'] as const) {
      await panel.send({ op: 'state', state: { phase } });
      let seen: unknown;
      assert.ok(await until(3, async () => (seen = await dot()) === labels[phase]), `${lang} ${phase}: ${String(seen)}`);
      assert.deepEqual(await page(OVERFLOW), [], `${lang} ${phase}`);
    }
    await resting(lang + ' every status stays on one row');
  }
});

test('with nothing to cancel, Esc asks first and only a second press while it asks ends; the reply under it comes back', options, async () => {
  const esc = (repeat = false) => page(`void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: ${repeat} }))`);
  for (const [lang, hint] of [['en', 'Esc again to end'], ['ja', '再度 Esc で終了'], ['zh-Hans', '再按 Esc 结束']]) {
    await open(lang);
    const before = (await phases()).length;
    const ended = async () => (await phases()).slice(before).includes('end');
    await type('?');
    await click('#send');
    assert.ok(await until(3, async () => (await phases()).slice(before).includes('text')));
    const id = (await panel.send<{ body?: { phase?: string; request_id?: string } }[]>({ op: 'posts' }))
      .filter(p => p.body?.phase === 'text').at(-1)!.body!.request_id!;
    await panel.send({ op: 'notice', code: 'answer', request: { token: id, label: 'OK' } });
    assert.ok(await until(3, async () => await status() === 'OK'), await status());
    await esc();
    await esc(true);
    assert.equal(await status(), hint);
    assert.equal(await page(`(s => s.scrollWidth <= s.clientWidth)(document.querySelector('main>span'))`), true, lang + ': the whole hint shows');
    assert.deepEqual(await page(OVERFLOW), []);
    assert.ok(await until(4, async () => await status() === 'OK'), 'the reply is back');
    await esc();
    await sleep(100);
    assert.equal(await ended(), false);
    await esc();
    assert.ok(await until(3, ended), 'the second press ends it');
  }
});
