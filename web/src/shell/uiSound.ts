// The game's own sounds for what the user clicks in the main window (game-ui/sound/), while 界面音效 is on.
import { getBridge } from '../bridge';
import { playOnSpeaker } from '../data/speaker';

type Cue = 'press' | 'back' | 'tab' | 'on' | 'off';
/** A cue is layers played together, each a list of takes one of which is picked. */
type Sounds = Record<Cue, string[][]>;

const BASE = '/game-ui/sound/';
/** The game mixes these about 25 dB under full scale. */
const GAIN = 2.5;
const CONTROL = 'button, a[href], [role="switch"], [role="tab"], [role="radio"], [role="option"], [role="menuitem"]';

/** A build without the game's art has none. */
export const hasUiSounds = () => document.documentElement.hasAttribute('data-kit');

function cueOf(control: Element): Cue {
  const role = control.getAttribute('role');
  // Read before the click changes it.
  if (role === 'switch') return control.getAttribute('aria-checked') === 'true' ? 'off' : 'on';
  if (role === 'tab' || role === 'radio') return 'tab';
  return control.matches('[data-stub="RoundKey"][data-kind="back"]') ? 'back' : 'press';
}

async function load(audio: AudioContext) {
  const get = (path: string) => fetch(BASE + path).then((r) => (r.ok ? r : Promise.reject(new Error(`${path}: ${r.status}`))));
  const sounds = (await (await get('audio.json')).json()) as Sounds;
  const paths = [...new Set(Object.values(sounds).flat(2))];
  const buffers = new Map(await Promise.all(paths.map(async (p) => [p, await audio.decodeAudioData(await (await get(p)).arrayBuffer())] as const)));
  return (cue: Cue) => {
    if (audio.state === 'suspended') void audio.resume();
    for (const takes of sounds[cue]) {
      const source = audio.createBufferSource(), gain = audio.createGain();
      source.buffer = buffers.get(takes[Math.floor(Math.random() * takes.length)]!)!;
      gain.gain.value = GAIN;
      source.connect(gain).connect(audio.destination);
      source.start();
    }
  };
}

export async function followUiSounds(): Promise<void> {
  if (!hasUiSounds()) return;
  const { settings } = getBridge();
  let audio: AudioContext | null = null;
  let play: Awaited<ReturnType<typeof load>> | null = null;
  const route = () => { if (audio) playOnSpeaker(audio).catch((e) => console.error('setting the speaker failed', e)); };
  let asked = 0;
  const read = async () => {
    const mark = ++asked;
    const on = (await settings.read()).saved.uiSounds === true;
    if (mark !== asked || on === (audio !== null)) return;
    const old = audio;
    play = null;
    audio = on ? new AudioContext() : null;
    void old?.close();
    if (!audio) return;
    route();
    const mine = audio;
    try {
      const ready = await load(mine);
      if (audio === mine) play = ready;
    } catch (e) {
      // Without it the next change of the setting would find the sounds already on.
      if (audio === mine) {
        audio = null;
        void mine.close();
      }
      throw e;
    }
  };
  const failed = (e: unknown) => console.warn('interface sounds failed', e);
  document.addEventListener('click', (e) => {
    const control = play && e.target instanceof Element ? e.target.closest(CONTROL) : null;
    if (control && !control.matches(':disabled, [aria-disabled="true"]')) play!(cueOf(control));
  }, true);
  settings.onChange(({ ids }) => {
    if (ids.includes('uiSounds')) read().catch(failed);
    if (ids.includes('soundOutput')) route();
  });
  navigator.mediaDevices?.addEventListener('devicechange', route);
  await read().catch(failed);
}
