// Chat tool row: the duration figure beside the bar carries its own rule (fixed width, tabular digits, right-aligned).
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ToolRow } from '../../src/pages/chat/ToolRow';

// The test run stubs CSS modules with a proxy that answers any name; the app's build exports the names camelCased.
vi.mock('../../src/pages/chat/Messages.module.css', async () => {
  const { preprocessCSS, resolveConfig } = await import('vite');
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const file = resolve(process.cwd(), 'src/pages/chat/Messages.module.css');
  // As vite.config.ts sets it; that file cannot be loaded under jsdom.
  const config = await resolveConfig({ configFile: false, css: { modules: { localsConvention: 'camelCaseOnly' } } }, 'build');
  const { modules } = await preprocessCSS(readFileSync(file, 'utf-8'), file, config);
  return { default: modules };
});

afterEach(cleanup);

it('gives the duration figure the class the built stylesheet exports', () => {
  const { container } = render(<ToolRow label="读文件" ms={1200} summary="a.ts" />);
  const figure = container.querySelector('[role="img"]')?.nextElementSibling;
  expect(figure?.textContent).toBe('1.2 s');
  expect(figure?.className).toMatch(/\S/);
});
