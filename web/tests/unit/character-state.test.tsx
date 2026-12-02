import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CHARACTER_STATE, VALENCE_SPAN } from '../../src/mock/fixtures';
import { BracketMeter } from '../../src/charts';

describe('mood bar', () => {
  it('draws below-baseline mood in s2 grey, not attention', () => {
    const { container } = render(<BracketMeter value={CHARACTER_STATE.valence!} max={VALENCE_SPAN} center={CHARACTER_STATE.baseline!} marks={[0]} label="心情" readout="−0.10" />);
    expect(screen.getByText('−0.10')).toBeTruthy();
    expect(container.querySelector('[data-stub="BracketMeter"]')?.getAttribute('data-level')).toBe('negative');
    expect(container.innerHTML).not.toContain('attention');
  });
});

