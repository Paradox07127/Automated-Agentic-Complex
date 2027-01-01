import { expect, test, type Page } from '@playwright/test';
import { CSP } from '../../../app/electron/src/common/ui.ts';
import { collectErrors } from './shots.ts';

/** The chat under the app's CSP, where a `style` attribute does nothing, with one sent message. */
async function sent(page: Page, text: string) {
  await page.route('**/*.html', async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, headers: { ...answer.headers(), 'content-security-policy': CSP.replaceAll('agentic-complex-ui:', "'self'") } });
  });
  await page.goto('main.html#/chat?plugins=all&still=1');
  const box = page.getByRole('region', { name: '消息' }).getByRole('textbox', { name: '消息' });
  await box.fill(text);
  await box.press('Enter');
  const message = page.locator('[data-formula]').first().locator('xpath=ancestor::*[@data-kind][1]');
  await expect(message.locator('.katex').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return message;
}

test('formulas keep their shape under the app CSP', async ({ page }) => {
  const errors = collectErrors(page);
  const message = await sent(page, '$x^2$ 和 $\\vec{v}$ 和 $\\color{#ff0000} c$\n\n$$\\frac{a}{b} + \\sqrt{d} + \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\\\ 5 & 6 \\\\ 7 & 8 \\end{pmatrix}$$');
  const boxes = await message.evaluate((root) => {
    const at = (formula: number, text: string) => {
      const html = root.querySelectorAll('[data-formula]')[formula]!.querySelector('.katex-html')!;
      return [...html.querySelectorAll('.mord')].filter((e) => e.children.length === 0 && e.textContent === text).map((e) => e.getBoundingClientRect().toJSON() as DOMRect)[0]!;
    };
    const svgs = [...root.querySelectorAll('.katex-html svg')].map((svg) => [svg.getBoundingClientRect().width, svg.getBoundingClientRect().height]);
    const red = [...root.querySelectorAll<HTMLElement>('.katex-html .mord')].find((e) => e.textContent === 'c' && e.children.length === 0)!;
    return { x: at(0, 'x'), two: at(0, '2'), a: at(3, 'a'), b: at(3, 'b'), one: at(3, '1'), seven: at(3, '7'), svgs, red: getComputedStyle(red).color };
  });
  expect(boxes.two.height).toBeLessThan(boxes.x.height);
  expect(boxes.two.bottom).toBeLessThan(boxes.x.bottom);
  expect(boxes.a.bottom).toBeLessThanOrEqual(boxes.b.top + boxes.b.height / 2);
  expect(Math.abs(boxes.a.left + boxes.a.width / 2 - boxes.b.left - boxes.b.width / 2)).toBeLessThan(2);
  expect(boxes.red).toBe('rgb(255, 0, 0)');
  // The arrow, the root and the two brackets; the brackets span the rows.
  expect(boxes.svgs).toHaveLength(4);
  for (const [width] of boxes.svgs) expect(width).toBeGreaterThan(5);
  expect(boxes.svgs.filter(([, height]) => height! > boxes.seven.top - boxes.one.top)).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('a formula wider than the chat scrolls in its own box at the smallest window, and copies as its LaTeX', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 900, height: 600 });
  const long = Array.from({ length: 24 }, (_, i) => `\\frac{a_{${i}}}{b_{${i}}}`).join(' + ');
  const wide = `\\frac{${'x + '.repeat(40)}1}{2}`;
  const source = `先看：\n$$\n${long}\n$$\n再看 $${wide}$ 这个，\n最后 $${'{'.repeat(1900)}x${'}'.repeat(1900)}$。`;
  const message = await sent(page, source);
  const [log, display, part] = [page.getByRole('log'), message.locator('[data-display]'), message.locator('[data-wide]')];
  for (const box of [display, part]) expect(await box.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await display.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
  expect(await log.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  expect(await message.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  // Braces too deep to draw stay their source.
  await expect(message.locator('[data-formula]').last()).toHaveText(/^\$\{+x\}+\$$/);
  // Her words alone can be selected; a drag over several lines runs past the others.
  await message.evaluate((el) => {
    (document.activeElement as HTMLElement).blur();
    el.querySelector('[data-formula]')!.parentElement!.parentElement!.dataset.selectable = '';
    getSelection()!.selectAllChildren(el.closest('[role="log"]')!);
  });
  await page.keyboard.press('ControlOrMeta+c');
  expect((await page.evaluate(() => navigator.clipboard.readText())).trim()).toBe(source);
});
