import { getBridge } from '../bridge';

/** What TypeScript's DOM types lack. */
type Routed = AudioContext & { readonly sinkId: string; setSinkId(id: string): Promise<void> };

/** The last call for each audio: they run one after another, so the newest choice is the one that stays. */
const turns = new WeakMap<AudioContext, Promise<void>>();

/** Has `audio` play on 声音输出设备, as her own voice does: on the system's default when none is chosen or it is unplugged. The page's ids
 *  are Chromium's own, so the device is found by its name, which Chromium may follow with the connection: `AirPods Pro (Bluetooth)`. */
export function playOnSpeaker(audio: AudioContext): Promise<void> {
  const mine = () => route(audio);
  const turn = (turns.get(audio) ?? Promise.resolve()).then(mine, mine);
  turns.set(audio, turn);
  return turn;
}

async function route(audio: AudioContext): Promise<void> {
  const { settings } = getBridge();
  const chosen = (await settings.read()).saved.soundOutput;
  const name = chosen ? (await settings.speakers()).find((d) => d.id === chosen)?.name : undefined;
  const outputs = name ? (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput') : [];
  const sink = (outputs.find((d) => d.label === name) ?? outputs.find((d) => d.label.startsWith(`${name} (`)))?.deviceId ?? '';
  const routed = audio as Routed;
  if (routed.sinkId !== sink) await routed.setSinkId(sink);
}
