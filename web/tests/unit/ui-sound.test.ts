import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { SettingsChange } from '../../src/bridge/settings';
import { followUiSounds } from '../../src/shell/uiSound';
import { FakeAudio, played } from './fakeAudio';

const contexts: Audio[] = [];
/** A sound's name is its path, which its buffer keeps. */
class Audio extends FakeAudio {
  constructor() {
    super();
    contexts.push(this);
  }
  decodeAudioData = async (data: ArrayBuffer) => new TextDecoder().decode(data);
}
const heard = () => played.splice(0).map(({ source }) => (source as unknown as { buffer: string }).buffer);
let saved: Record<string, unknown>;
let changed: (c: SettingsChange) => void;
beforeEach(async () => {
  document.documentElement.setAttribute('data-kit', '');
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  saved = {};
  vi.stubGlobal('AudioContext', Audio);
  vi.stubGlobal('fetch', async (url: string) => {
    const path = url.slice(url.lastIndexOf('/') + 1);
    return new Response(path === 'audio.json' ? JSON.stringify(Object.fromEntries(['press', 'back', 'tab', 'on', 'off'].map((c) => [c, [[c]]]))) : path);
  });
  vi.spyOn(bridge.settings, 'read').mockImplementation(async () => ({ saved }) as never);
  vi.spyOn(bridge.settings, 'onChange').mockImplementation((cb) => ((changed = cb), () => {}));
  document.body.innerHTML = `
    <button id="press"><i></i></button><button id="dead" disabled></button><button id="tab" role="tab"></button>
    <button id="switch" role="switch" aria-checked="false"></button><button id="back" data-stub="RoundKey" data-kind="back"></button><p></p>`;
  await followUiSounds();
});
afterEach(() => {
  document.documentElement.removeAttribute('data-kit');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const click = (at: string) => document.querySelector<HTMLElement>(at)!.click();

it('sounds what the user clicks while 界面音效 is on, and nothing once it is off', async () => {
  const flip = document.querySelector('#switch')!;
  flip.addEventListener('click', () => flip.setAttribute('aria-checked', String(flip.getAttribute('aria-checked') !== 'true')));
  click('#press');
  expect(heard()).toEqual([]);

  saved = { uiSounds: true };
  changed({ ids: ['uiSounds'] } as SettingsChange);
  await vi.waitFor(() => { click('#press i'); expect(heard()).toEqual(['press']); });
  for (const at of ['#dead', 'p', '#tab', '#switch', '#switch', '#back']) click(at);
  expect(heard()).toEqual(['tab', 'on', 'off', 'back']);
  // The system stopped the sound: after sleep, or without an output.
  await contexts.at(-1)!.suspend();
  click('#press');
  expect(contexts.at(-1)!.state).toBe('running');
  heard();

  saved = { uiSounds: false };
  changed({ ids: ['uiSounds'] } as SettingsChange);
  await vi.waitFor(() => { click('#press'); expect(heard()).toEqual([]); });
});

it('is off when the setting was turned off before an earlier read answered, and loads again after the files failed once', async () => {
  const bridge = window.agenticComplex!;
  let late!: () => void;
  vi.mocked(bridge.settings.read).mockImplementationOnce(() => new Promise((resolve) => { late = () => resolve({ saved: { uiSounds: true } } as never); }));
  changed({ ids: ['uiSounds'] } as SettingsChange);
  changed({ ids: ['uiSounds'] } as SettingsChange);
  await new Promise((r) => setTimeout(r));
  late();
  await new Promise((r) => setTimeout(r, 20));
  click('#press');
  expect(heard()).toEqual([]);

  const files = globalThis.fetch;
  vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  saved = { uiSounds: true };
  changed({ ids: ['uiSounds'] } as SettingsChange);
  await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
  vi.stubGlobal('fetch', files);
  changed({ ids: ['uiSounds'] } as SettingsChange);
  await vi.waitFor(() => { click('#press'); expect(heard()).toEqual(['press']); });
});
