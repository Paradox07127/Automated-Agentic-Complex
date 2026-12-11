// CharacterArt: the host's head / portrait when it has a URL, the page's placeholder without one or once the image fails.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CharacterArt } from '../../src/ui';

afterEach(cleanup);

const placeholder = <svg data-testid="placeholder" />;

describe('CharacterArt', () => {
  it('shows the host image, top-aligned for a head', () => {
    const { container } = render(<CharacterArt src="agentic-complex-ui://app/characters/cedar/head.png" kind="head" w={44} h={44} fallback={placeholder} />);
    const img = container.querySelector('img');
    expect(img?.getAttribute('src')).toBe('agentic-complex-ui://app/characters/cedar/head.png');
    expect(img?.dataset.kind).toBe('head');
    expect([img?.getAttribute('width'), img?.getAttribute('height')]).toEqual(['44', '44']);
    expect(img?.getAttribute('alt')).toBe('');
    expect(screen.queryByTestId('placeholder')).toBeNull();
  });

  it('shows the placeholder without a URL', () => {
    const { container } = render(<CharacterArt kind="portrait" w={520} h={520} fallback={placeholder} />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('placeholder')).toBeTruthy();
  });

  it('falls back to the placeholder when the image fails, and tries a new URL again', () => {
    const { container, rerender } = render(<CharacterArt src="agentic-complex-ui://app/characters/cedar/portrait.png" kind="portrait" w={520} h={520} fallback={placeholder} />);
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('placeholder')).toBeTruthy();
    rerender(<CharacterArt src="agentic-complex-ui://app/characters/dahlia/portrait.png" kind="portrait" w={520} h={520} fallback={placeholder} />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('agentic-complex-ui://app/characters/dahlia/portrait.png');
  });
});

describe('the art mark set when CharacterArt loads', () => {
  const probes: { src: string; onload: (() => void) | null; onerror: (() => void) | null }[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    probes.length = 0;
    delete document.documentElement.dataset.art;
  });
  const stubImage = () =>
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          probes.push(this);
        }
      },
    );
  const load = async () => {
    vi.resetModules();
    await import('../../src/ui/CharacterArt');
  };

  it('marks the page only once the bundled emblem loads', async () => {
    vi.stubEnv('VITE_EF_ART', '1');
    stubImage();
    await load();
    expect(probes.map((p) => p.src)).toEqual(['art/brand/emblem.png']);
    expect(document.documentElement.dataset.art).toBeUndefined();
    probes[0]?.onload?.();
    expect(document.documentElement.dataset.art).toBe('');
  });

  it('leaves the page unmarked in an app built without art', async () => {
    vi.stubEnv('VITE_EF_ART', '1');
    stubImage();
    await load();
    probes[0]?.onerror?.();
    expect(document.documentElement.dataset.art).toBeUndefined();
  });
});
