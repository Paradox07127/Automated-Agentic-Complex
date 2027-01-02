import { expect, test, type Page } from '@playwright/test';
import en from '../../../protocol/i18n/en/features.json' with { type: 'json' };
import { collectErrors } from './shots.ts';

async function open(page: Page, params: Record<string, string>) {
  await page.goto('about:blank');
  await page.goto(`stack.html#/bubble?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

test('hovering and replying grows the bubble into the talk window with the thought', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { demo: 'thought' });
  const card = page.locator('[data-talk="bubble"]');
  await card.hover();
  await expect(card.getByRole('button', { name: '回复', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '回复', exact: true }).click();
  const talk = page.locator('[data-talk="window"]');
  await expect(talk.getByRole('dialog', { name: '快速输入' })).toBeVisible();
  await expect(talk.getByRole('log')).toContainText('测试又红了');
  await talk.getByRole('textbox').press('Escape');
  await expect(page.getByRole('dialog', { name: '快速输入' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a line longer than the bubble holds opens the window and fills it between the two avatar columns', async ({ page }) => {
  await open(page, { demo: 'passage' });
  const talk = page.locator('[data-talk="window"]');
  await expect(talk).toBeVisible();
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
  const [win, face, say] = await Promise.all([talk, talk.locator('[data-stub="CommFace"]'), talk.locator('[data-say]')].map(async (l) => (await l.boundingBox())!));
  const gutter = say!.x - win!.x;
  expect(gutter).toBeGreaterThanOrEqual(face!.x + face!.width - win!.x);
  // The user's column at the right is as wide as hers at the left, within the bubble's tail.
  expect(win!.x + win!.width - (say!.x + say!.width)).toBeLessThanOrEqual(gutter + 8);
  expect(await talk.getByRole('log').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('her words in the talk window are selected by a drag over them, its title and keys are not', async ({ page }) => {
  await open(page, { demo: 'passage' });
  const talk = page.locator('[data-talk="window"]');
  await expect(talk).toBeVisible();
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
  const said = talk.locator('[data-who="her"] [role="status"] > div').first();
  expect(await said.evaluate((el) => getComputedStyle(el).userSelect)).toBe('text');
  const b = (await said.boundingBox())!;
  await page.mouse.move(b.x + 2, b.y + 6);
  await page.mouse.down();
  await page.mouse.move(b.x + 90, b.y + 6, { steps: 4 });
  await page.mouse.up();
  const words = await page.evaluate(() => getSelection()!.toString());
  expect(words.length).toBeGreaterThan(2);
  expect(await said.textContent()).toContain(words);
  for (const el of [talk.locator('[data-drag]'), talk.getByRole('button').first()]) expect(await el.evaluate((e) => getComputedStyle(e).userSelect)).toBe('none');
});

test('the talk window shows the three squares while she thinks and after the words she writes', async ({ page }) => {
  await open(page, { demo: 'passage' });
  const talk = page.locator('[data-talk="window"]');
  await expect(talk).toBeVisible();
  const push = (event: string, data: object) => page.evaluate(([event, data]) => {
    window.dispatchEvent(new CustomEvent('agentic-complex-fake-event', { detail: { event, id: null, data: JSON.stringify(data) } }));
  }, [event, data] as const);
  // The box round the squares is the plate, which fits what it holds.
  const held = (phase: string) => talk.locator(`[data-phase="${phase}"] i`).first().evaluate((i) => {
    const dots = i.parentElement!, plate = dots.closest('[data-say]')!;
    return getComputedStyle(dots).visibility === 'visible' && dots.getBoundingClientRect().right <= plate.getBoundingClientRect().right;
  });
  await push('turn_accepted', { line_id: 'q', conversation_id: null, side: false });
  await expect.poll(() => held('thinking')).toBe(true);
  await push('line', { line_id: 'q', text_delta: '好的，我看看', final: false, cancelled: false, error: null, lane: 'character', reason: null });
  await expect.poll(() => held('streaming')).toBe(true);
});

test('a line that comes while the last drops of a burst fly stands at its width at once', async ({ page }) => {
  await page.goto('stack.html#/bubble');
  await expect(page.locator('[data-surface-root="bubble"]')).toBeAttached();
  const widths = await page.evaluate(async () => {
    const say = (line_id: string, text_delta: string) => window.dispatchEvent(new CustomEvent('agentic-complex-fake-event', {
      detail: { event: 'line', id: null, data: JSON.stringify({ line_id, text_delta, final: true, cancelled: false, error: null, lane: 'character', reason: null }) },
    }));
    const frame = () => new Promise(requestAnimationFrame);
    const card = () => document.querySelector<HTMLElement>('[data-talk="bubble"]');
    say('a', '早上好。');
    while (!card()?.closest('[inert]')) await frame();
    const left = performance.now();
    // The talk is over (LEAVE_MS) and the card is still there for its drops.
    while (performance.now() - left < 560) await frame();
    if (card()?.dataset.torn !== 'gone') return 'no burst';
    say('b', '新的一句，比前一句要长一些，看看宽度。');
    const seen: number[] = [];
    while (seen.length < 20) {
      await frame();
      if (card() && !card()!.closest('[inert]')) seen.push(card()!.offsetWidth);
    }
    return [...new Set(seen)];
  });
  expect(widths).toHaveLength(1);
});

test('a question card shows its keys and a long option whole', async ({ page }) => {
  await open(page, { demo: 'question', plugins: 'all' });
  const option = page.locator('[data-stub="RadioPill"]').last();
  await option.evaluate((el) => void (el.lastChild!.textContent = 'Put it in a section of its own at the end, with only the results and the links'));
  expect(await option.evaluate((el) => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight])).toEqual([0, 0]);
  const body = page.locator('[data-stub="PopWin"] section > div');
  await body.getByRole('textbox').fill('包含');
  await expect(body.getByRole('button', { name: '提交回答' })).toBeVisible();
  expect(await body.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0);
});

for (const lang of ['zh-Hans', 'en', 'ja'])
  test(`a dangerous call with a long command shows its rule whole and keeps both decisions inside the card in ${lang}`, async ({ page }) => {
    await open(page, { demo: 'confirm-danger', lang });
    const card = page.locator('[data-confirm]');
    const alarm = card.locator('[data-risk]');
    await expect(alarm).toBeVisible();
    await alarm.evaluate((p, text) => void (p.textContent = text), en.approval.dangerRule.recursive_permissions);
    await card.locator('q').evaluate((q) => void (q.textContent = 'rm -rf build/ && swift build --configuration release && '.repeat(6)));
    expect(await alarm.evaluate((p) => p.scrollWidth <= p.clientWidth && p.scrollHeight <= p.clientHeight)).toBe(true);
    const [deny, allow] = await card.locator('[data-stub="PopWin"] > :last-child button').all();
    await allow!.click();
    await expect(allow!).toContainText(/确认批准|Confirm|承認確定/);
    const box = (await card.boundingBox())!;
    for (const key of [deny!, allow!]) {
      const b = (await key.boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(box.x);
      expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width);
      expect(b.y + b.height).toBeLessThanOrEqual(box.y + box.height);
    }
  });

test('a long title gives way to the countdown beside it', async ({ page }) => {
  await open(page, { demo: 'confirm-danger' });
  const band = page.locator('[data-stub="PopWin"] [data-drag]');
  await band.locator('span').first().evaluate((s) => void (s.textContent = '逐个修好失败的测试并写清原因'.repeat(6)));
  const [win, timer] = await Promise.all([band.boundingBox(), page.getByRole('timer').boundingBox()]);
  expect(timer!.x + timer!.width).toBeLessThanOrEqual(win!.x + win!.width);
  expect(await band.evaluate((b) => b.scrollWidth <= b.clientWidth)).toBe(true);
});

for (const [what, params, frame, name] of [
  ['the talk window', { demo: 'passage' }, '[data-talk="window"]', '关闭'],
  ['the input alone', { mode: 'input' }, '[data-talk="capsule"]', '关闭'],
  ['an approval', { demo: 'confirm-danger' }, '[data-stub="PopWin"] section', '收起'],
] as const)
  test(`the whole ✕ of ${what} stands inside its card`, async ({ page }) => {
    await open(page, params);
    const card = page.locator(frame);
    await expect(card).toBeVisible();
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
    const [box, x] = (await Promise.all([card.boundingBox(), card.getByRole('button', { name }).boundingBox()])) as { x: number; y: number; width: number; height: number }[];
    expect(x!.y).toBeGreaterThanOrEqual(box!.y);
    expect(x!.x + x!.width).toBeLessThanOrEqual(box!.x + box!.width);
  });

test('a reply sticker fits inside the bubble and aligns with her words in the expanded window', async ({ page }) => {
  await open(page, { demo: 'sticker' });
  const card = page.locator('[data-talk="bubble"]');
  const sticker = card.locator('[data-sticker]');
  await expect(sticker).toBeVisible();
  const [cardBox, imgBox] = (await Promise.all([card.boundingBox(), sticker.boundingBox()])) as { x: number; y: number; width: number; height: number }[];
  expect(imgBox!.x).toBeGreaterThanOrEqual(cardBox!.x);
  expect(imgBox!.x + imgBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
  expect(imgBox!.y + imgBox!.height).toBeLessThanOrEqual(cardBox!.y + cardBox!.height);

  await card.hover();
  await page.getByRole('button', { name: '回复', exact: true }).click();
  const talk = page.locator('[data-talk="window"]');
  await expect(talk).toBeVisible();
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
  const [sayBox, winImgBox] = (await Promise.all([talk.locator('[data-say]').first().boundingBox(), talk.locator('[data-sticker]').boundingBox()])) as { x: number; y: number; width: number; height: number }[];
  expect(Math.abs(winImgBox!.x - sayBox!.x)).toBeLessThanOrEqual(2);
  expect(await talk.getByRole('log').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});
