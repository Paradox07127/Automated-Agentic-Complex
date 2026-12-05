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

