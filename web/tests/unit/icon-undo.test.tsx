// Icon's undo and redo: the same turning arrow, redo mirrored.
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Icon } from '../../src/ui/Icon';

afterEach(cleanup);

const glyph = (name: 'undo' | 'redo') => render(<Icon name={name} label={name} />).container.querySelector('svg')!;

describe('Icon undo / redo', () => {
  it('draws each as its own glyph, redo the mirror of undo', () => {
    const undo = glyph('undo');
    const redo = glyph('redo');
    expect(undo.dataset.icon).toBe('undo');
    expect(redo.dataset.icon).toBe('redo');
    const u = undo.querySelector('path')!.getAttribute('d');
    const r = redo.querySelector('path')!.getAttribute('d');
    expect(u).toBeTruthy();
    expect(r).toBeTruthy();
    expect(r).not.toBe(u);
  });
});
