// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const REPO = join(process.cwd(), '..');

describe('docs-site emit-bundle', () => {
  let out = '';
  beforeAll(() => {
    out = mkdtempSync(join(tmpdir(), 'docs-bundle-'));
    execFileSync(process.execPath, [join(REPO, 'docs-site/scripts/emit-bundle.mjs'), out]);
  });
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('writes llms-full.txt with key names and real links, not the docs placeholders', () => {
    const full = readFileSync(join(out, 'llms-full.txt'), 'utf8');
    expect(full.match(/\{key:\w+\}/g)).toBeNull();
    expect(full.match(/\]\(app:[^)]*\)/g)).toBeNull();
    expect(full.match(/^> \[![A-Z]+\]/gm)).toBeNull();
    expect(full.match(/\]\(\.\.?\/[^)]*\)/g)).toBeNull();
  });

  it('lists every guide in docs/guides under its own heading', () => {
    const guides = readdirSync(join(REPO, 'docs/guides'))
      .filter((file) => file.endsWith('.md') && !file.endsWith('.en.md'))
      .map((file) => {
        const h1 = /^# (.+)$/m.exec(readFileSync(join(REPO, 'docs/guides', file), 'utf8'))![1];
        return `- ${h1} (id: ${file.replace(/\.md$/, '')})`;
      });
    const llms = readFileSync(join(out, 'llms.txt'), 'utf8');
    const section = llms.split('## Deployment & Tuning Guides\n')[1]!.split('\n\n')[0]!.split('\n');
    expect(section.sort()).toEqual(guides.sort());
  });
});

describe('docs-site sidebar', () => {
  it('stops the build when a manual group has no English label', async () => {
    vi.doMock('@astrojs/starlight', () => ({ default: (options: unknown) => options }));
    vi.doMock('astro/config', () => ({ defineConfig: (config: unknown) => config }));
    vi.doMock('node:fs', async (importOriginal) => {
      const fs = await importOriginal<typeof import('node:fs')>();
      const readFileSync = ((file: string, ...rest: [BufferEncoding]) =>
        String(file).endsWith('manual/index.json') ? JSON.stringify({ groups: [{ id: 'new', label: '新组' }] }) : fs.readFileSync(file, ...rest)) as typeof fs.readFileSync;
      return { ...fs, default: { ...fs, readFileSync }, readFileSync };
    });
    await expect(import(join(REPO, 'docs-site/astro.config.mjs'))).rejects.toThrow(/new/);
  });
});
