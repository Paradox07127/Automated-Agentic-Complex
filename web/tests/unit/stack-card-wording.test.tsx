import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CountdownRing } from '../../src/charts';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  window.location.hash = '';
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
