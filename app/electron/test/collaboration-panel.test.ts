// The collaboration bar in a real (hidden) Electron window: its resting size, how it grows upwards and back, and that every
// control still reaches the main process.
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

interface Frame { frame: Rectangle; mask: Rectangle; area: Rectangle }
const frame = () => panel.send<Frame>({ op: 'frame' });
const page = <T = unknown>(js: string) => panel.send<T>({ op: 'eval', js });
const bottom = (r: Rectangle) => r.y + r.height;
async function sized(what: string, ok: (r: Rectangle) => boolean): Promise<Rectangle> {
  let last: Rectangle | null = null;
  assert.ok(await until(3, async () => ok(last = (await frame()).frame)), `${what}: ${JSON.stringify(last)}`);
  return last!;
}
const resting = (what: string) => sized(what, r => r.width === REST.width && r.height === REST.height);
async function open(lang = 'zh-Hans', dictation = true) {
  assert.equal(await panel.send({ op: 'show', lang, desktop: false, dictation }), true);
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
const dot = () => page<string>(`document.querySelector('b').getAttribute('aria-label')`);
const fieldWidth = () => page<number>(`document.querySelector('#field').getBoundingClientRect().width`);

test('the bar rests as one 420 × 46 row of dot, input, mic and stop; its mask is the tallest it grows to', options, async () => {
  const rest = await open();
  const row = await page<string[]>(`[...document.querySelectorAll('main>*,form>*')].filter(e => e.offsetParent).map(e => e.id || e.tagName)`);
  assert.deepEqual(row, ['B', 'SPAN', 'FORM', 'field', 'mic', 'voice', 'end']);
  assert.equal(await page(`document.querySelector('main>span').getBoundingClientRect().width`), 0, 'the empty status takes no width');
  assert.deepEqual(await page(`[...document.querySelectorAll('main>*')].filter(e => e.offsetParent)
    .map(e => Math.round(e.getBoundingClientRect().bottom)).filter((y, i, all) => y !== all[0])`), [], 'one row');
  const { mask } = await frame();
  assert.deepEqual(mask, { x: rest.x, y: bottom(rest) - TALLEST, width: REST.width, height: TALLEST });
  assert.equal(await page(`document.querySelector('#end').getAttribute('aria-label')`), '结束协作');
  assert.equal(await page(`document.querySelector('#mic').getAttribute('aria-label')`), '按住说话');
  // A standing status as long as the old one took this much width from the input.
  const wide = await fieldWidth();
  await panel.send({ op: 'notice', code: 'acting', request: { token: '', label: '共享中 │ 画面和请求按量计费' } });
  assert.ok(await until(3, async () => await status() === '共享中 │ 画面和请求按量计费'));
  assert.ok(wide >= await fieldWidth() + 60, `${wide} at rest`);
});

test('the dot names the scope and the resting state', options, async () => {
  await open();
  for (const [scope, label] of [['display', '协作中·当前屏幕'], ['desktop', '协作中·所有屏幕'], ['window', '协作中·当前窗口']]) {
    await panel.send({ op: 'state', state: { scope: scope as 'window' } });
    let seen: unknown;
    assert.ok(await until(3, async () => (seen = await dot()) === label), `${scope}: ${String(seen)}`);
  }
  await panel.send({ op: 'state', state: { phase: 'dormant', receiving: false } });
  assert.ok(await until(3, async () => await dot() === '待命'));
  assert.equal(await status(), '', 'the dot carries dormant, not the status text');
  await panel.send({ op: 'state', state: { phase: 'sharing', receiving: true } });
  assert.ok(await until(3, async () => await dot() === '协作中·当前窗口'));
});

test('a success notice clears by itself and an error stays', options, async () => {
  await open();
  await panel.send({ op: 'notice', code: 'sent' });
  assert.ok(await until(3, async () => await status() === '已收到'));
  assert.ok(await until(2, async () => await status() === ''), 'sent clears within 2 s');
  await panel.send({ op: 'notice', code: 'capture_failed' });
  assert.ok(await until(3, async () => await status() === '请检查录屏权限'));
  await sleep(2500);
  assert.equal(await status(), '请检查录屏权限');
});

test('a draft grows the input up to three lines from the bottom edge and the bar returns to rest when it is cleared', options, async () => {
  const rest = await open();
  await type('第一行');
  await resting('one line stays at rest');
  await type(LONG);
  const grown = await sized('three lines', r => r.height > REST.height);
  assert.equal(grown.height, 82);
  assert.deepEqual([grown.x, bottom(grown)], [rest.x, bottom(rest)], 'grows upwards');
  assert.equal(await page(`document.querySelector('#request').clientHeight < document.querySelector('#request').scrollHeight`), true,
    'the fourth line scrolls');
  await type('');
  const back = await resting('back at rest');
  assert.deepEqual(back, rest);
});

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

test('a manual card grows the bar; copy keeps it, close returns it to rest', options, async () => {
  const rest = await open();
  await panel.send({ op: 'notice', code: 'manual', request: { token: 'm1', label: 'SELECT 1;\nSELECT 2;' } });
  const grown = await sized('manual', r => r.height > REST.height);
  assert.equal(grown.height, 112);
  await click('#copy');
  assert.equal(await page(`document.querySelector('#original').value`), 'SELECT 1;\nSELECT 2;');
  assert.equal((await frame()).frame.height, grown.height);
  await click('#dismiss');
  await posted('dismiss');
  assert.deepEqual(await resting('after close'), rest);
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

test('hold-to-talk asks agentd for a draft and the stop button ends the session', options, async () => {
  await open();
  await page(`document.querySelector('#mic').dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }))`);
  await posted('draft_begin');
  await page(`document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }))`);
  await click('#end');
  await posted('end');
});

test('the Esc key cap shows only while Esc pressed twice elsewhere can stop her', options, async () => {
  await open();
  await panel.send({ op: 'notice', code: 'responding', request: { token: 'r1', label: '' } });
  assert.ok(await until(3, () => shown('#interrupt')), 'a reply in progress can be stopped from the bar');
  assert.equal(await shown('kbd'), false);
  await panel.send({ op: 'notice', code: 'acting', request: { token: 't1', label: '正在打开浏览器' } });
  assert.ok(await until(3, () => shown('kbd')), 'while she acts Esc twice stops her');
  assert.equal(await shown('#interrupt'), true);
});

test('a bar without dictation shows no mic, and a draft it is asked for fails here without reaching agentd', options, async () => {
  await open('zh-Hans', false);
  assert.equal(await shown('#mic'), false);
  const before = (await phases()).length;
  await click('#mic');
  assert.ok(await until(3, async () => await status() === '识别不可用，请打字'), await status());
  assert.deepEqual((await phases()).slice(before).filter(p => p.startsWith('draft')), []);
});

test('a session dormant before the bar has loaded opens with the dormant headline', options, async () => {
  assert.equal(await panel.send({ op: 'show', lang: 'zh-Hans', desktop: false, state: { phase: 'dormant', receiving: false } }), true);
  let seen: unknown;
  assert.ok(await until(3, async () => (seen = await dot()) === '待命'), String(seen));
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

test('a dormant session keeps the resting row and the draft', options, async () => {
  const rest = await open();
  await type('还没发的话');
  await panel.send({ op: 'state', state: { phase: 'dormant', receiving: false } });
  assert.ok(await until(3, async () => await dot() === '待命'));
  assert.equal(await page(`document.querySelector('#request').value`), '还没发的话');
  assert.deepEqual(await resting('dormant'), rest);
});

test('standby grows the bar for its restart row; a restarted session opens at rest on the same bottom edge', options, async () => {
  const rest = await open();
  await panel.send({ op: 'standby' });
  const grown = await sized('standby', r => r.height > REST.height);
  assert.equal(bottom(grown), bottom(rest));
  assert.equal(await shown('#restart'), true);
  assert.equal(await page(`document.querySelector('#end').getAttribute('aria-label')`), '关闭');
  await click('#restart');
  await posted('restart');
  assert.equal(await panel.send({ op: 'show', lang: 'zh-Hans', desktop: false }), true);
  assert.deepEqual(await resting('restarted'), rest);
});

test('a bar the user moved grows from where it was left, and down from the top of the screen without moving its rest', options, async () => {
  await open();
  const { area } = await frame();
  for (const y of [area.y + 300, area.y]) {
    const moved = await panel.send<Rectangle>({ op: 'move', x: area.x + 40, y });
    await panel.send({ op: 'notice', code: 'manual', request: { token: 'm1', label: 'x' } });
    const grown = await sized('manual after a move', r => r.height > REST.height);
    if (y > area.y) assert.equal(bottom(grown), bottom(moved));
    else assert.equal(grown.y, area.y, 'stays on screen');
    await click('#dismiss');
    assert.deepEqual(await resting('back where it was left'), moved);
  }
});

test('the mask covers a bar the user dragged below the work area', options, async () => {
  await open();
  const { area } = await frame();
  const moved = await panel.send<Rectangle>({ op: 'move', x: area.x + 40, y: bottom(area) - 20 });
  assert.ok(bottom(moved) > bottom(area), JSON.stringify({ moved, area }));
  const { frame: f, mask } = await frame();
  assert.ok(mask.x <= f.x && mask.y <= f.y && mask.x + mask.width >= f.x + f.width && bottom(mask) >= bottom(f),
    JSON.stringify({ frame: f, mask }));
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
    assert.deepEqual(await resting(lang + ' every status stays on one row'), (await frame()).frame);
    assert.equal((await frame()).frame.height, REST.height);
  }
});
