import fs from 'node:fs';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// Chrome on Windows tests the account for an empty password (LogonUser) in a new user directory, a failed logon that counts towards
// the account's lockout, unless its state says a password this new or newer was tested. Playwright takes no directory of ours.
if (process.platform === 'win32') {
  const mkdtemp = fs.promises.mkdtemp as (prefix: string) => Promise<string>;
  fs.promises.mkdtemp = (async (prefix: string) => {
    const dir = await mkdtemp(prefix);
    if (prefix.includes('dev_profile-')) {
      fs.writeFileSync(join(dir, 'Local State'), JSON.stringify({ password_manager: { os_password_blank: false, os_password_last_changed: String(2n ** 62n) } }));
    }
    return dir;
  }) as typeof fs.promises.mkdtemp;
}

// Parallel worktrees each set EF_WEB_PORT; vite preview uses --strictPort.
const port = Number(process.env.EF_WEB_PORT ?? 4317);

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: true,
  timeout: 120_000,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}/`,
    viewport: { width: 1280, height: 800 },
    colorScheme: 'dark',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
  ],
  webServer: {
    command: `npm run build && npx vite preview --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}/main.html`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
