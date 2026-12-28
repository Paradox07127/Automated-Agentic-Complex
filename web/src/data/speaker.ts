import { getBridge } from '../bridge';

/** What TypeScript's DOM types lack. */
type Routed = AudioContext & { readonly sinkId: string; setSinkId(id: string): Promise<void> };

/** Has `audio` play on 声音输出设备, as her own voice does: on the system's default when none is chosen or it is unplugged. The page's ids
 *  are Chromium's own, so the device is found by its name, which Chromium may follow with the connection: `AirPods Pro (Bluetooth)`. */
export async function playOnSpeaker(audio: AudioContext): Promise<void> {
  const { settings } = getBridge();
  const chosen = (await settings.read()).saved.soundOutput;
  const name = chosen ? (await settings.speakers()).find((d) => d.id === chosen)?.name : undefined;
  const outputs = name ? await navigator.mediaDevices.enumerateDevices() : [];
  const sink = outputs.find((d) => d.kind === 'audiooutput' && (d.label === name || d.label.startsWith(`${name} (`)))?.deviceId ?? '';
  const routed = audio as Routed;
  if (routed.sinkId !== sink) await routed.setSinkId(sink);
}
