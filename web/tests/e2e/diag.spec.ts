import { expect, test } from '@playwright/test';

// Diag: the 运行来源 line tells a packaged app from a dev deployment.

test('diag: 运行来源 names the packaged app, or marks a dev deployment with its commit', async ({ page }) => {
  await page.goto('main.html#/diag?still=1');
  const line = page.locator('p').filter({ hasText: '运行来源' });
  await expect(line).toBeVisible();
  await expect(line).not.toHaveAttribute('data-dev');
  await page.goto('main.html#/diag?still=1&source=dev');
  await page.reload();
  await expect(line).toContainText('09c8967d0');
  await expect(line).toHaveAttribute('data-dev', 'true');
});


test('diag at 800×600: the tab rail shows whole tabs only, and scrolling it brings the rest in whole', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.goto('main.html#/diag?still=1&plugins=all');
  const rail = page.locator('[role="tablist"]').filter({ has: page.getByRole('tab', { name: '总览' }) }).locator('..');
  await expect(page.getByRole('tab', { name: '日志' })).toBeAttached();
  const cut = () =>
    rail.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [...el.querySelectorAll('[role="tab"]')]
        .map((t) => t.getBoundingClientRect())
        .filter((r) => r.right > box.left + 1 && r.left < box.right - 1)
        .filter((r) => r.left < box.left - 1 || r.right > box.right + 1).length;
    });
  await expect.poll(cut).toBe(0);
  await page.getByRole('tab', { name: '日志' }).click();
  await expect(page.getByRole('tab', { name: '日志' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(cut).toBe(0);
  // Opened by its address, the last tab is in view and whole.
  await page.goto('main.html#/diag?still=1&plugins=all&tab=logs');
  await page.reload();
  const logs = page.getByRole('tab', { name: '日志' });
  await expect(logs).toHaveAttribute('aria-selected', 'true');
  await expect.poll(cut).toBe(0);
  await expect
    .poll(() => logs.evaluate((t) => {
      const r = t.getBoundingClientRect();
      const box = t.closest('[role="tablist"]')!.parentElement!.getBoundingClientRect();
      return r.left >= box.left - 1 && r.right <= box.right + 1;
    }))
    .toBe(true);
});
