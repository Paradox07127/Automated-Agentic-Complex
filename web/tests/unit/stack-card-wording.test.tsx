import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CountdownRing } from '../../src/charts';
import tokensJson from '../../src/design/tokens.json';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  window.location.hash = '';
});

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const src = (p: string) => readFileSync(resolve(srcDir, p), 'utf8');

describe('wide display face', () => {
  it('bundles the variable HarmonyOS Sans SC', () => {
    const base = src('design/base.css');
    expect(base).toContain("font-family: 'HarmonyOS Sans SC'");
    expect(base).not.toContain('anybody');
    expect(tokensJson.type.family['font-wide']).toMatch(/^"HarmonyOS Sans SC"/);
  });
});

describe('countdown ring wording', () => {
  it('does not say 即将超时 once time is up', () => {
    render(<CountdownRing secondsLeft={0} windowS={55} />);
    const timer = screen.getByRole('timer');
    expect(timer.textContent).toContain('已超时');
    expect(timer.textContent).not.toContain('即将超时');
    expect(timer.getAttribute('aria-label')).not.toContain('即将超时');
  });

  it('writes urgentText in the last 10 s', () => {
    render(<CountdownRing secondsLeft={5} windowS={8} urgentText="即将重启" />);
    const timer = screen.getByRole('timer');
    expect(timer.textContent).toContain('即将重启');
    expect(timer.getAttribute('aria-label')).toContain('即将重启');
    expect(timer.textContent).not.toContain('即将超时');
  });
});
