// The 天气 row: config.json `render_weather` goes to the desktop renderer as C3 `set_presentation.weather`, again before
// `valid_for_seconds` runs out (the renderer turns clear when it does).
import { current, settingValues } from '../../common/settings.ts';
import type { Body } from '../../common/c3.ts';
import type { A2c } from '../../common/c3.generated.ts';
import { shellPlatform } from '../platform/index.ts';
import type { HostLink } from './link.ts';

const WEATHER_TIMING = {
  /** `valid_for_seconds`: C3's maximum. */
  hold: 3600,
  /** Seconds after a send that it is sent again, inside `hold`. */
  renew: 3000,
} as const;

interface WeatherPorts {
  /** config.json as saved now. */
  settings(): Record<string, unknown>;
  link: Pick<HostLink, 'connected' | 'currentCharacter' | 'sendSetPresentation' | 'on'>;
  log(line: string): void;
}

export class WeatherDriver {
  private readonly ports: WeatherPorts;
  private req = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The last weather the renderer took is clear; each character starts clear. */
  private clear = true;

  constructor(ports: WeatherPorts) {
    this.ports = ports;
    ports.link.on((e) => {
      if (e.kind === 'lost') this.stop();
      else if (e.kind === 'character' && e.event.kind !== 'failed') this.saved();
    });
  }

  /** The link's onPresentationState. */
  state(s: Body<A2c['presentation_state']>): void {
    if (s.phase === 'rejected') this.ports.log(`weather rejected req=${s.req} character=${s.character} reason=${s.reason}`);
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  saved(): void {
    this.stop();
    const link = this.ports.link, character = link.currentCharacter;
    if (!link.connected || character === null) return;
    const values = current(settingValues(this.ports.settings()), null, shellPlatform()).values;
    const condition = values.render_weather as 'clear' | 'rain' | 'snow';
    if (condition === 'clear' && this.clear) return;
    const weather = { condition, intensity: condition === 'clear' ? 0 : 0.6 };
    if (!link.sendSetPresentation(this.req, character, { weather, valid_for_seconds: WEATHER_TIMING.hold })) return;
    this.req += 1;
    this.clear = condition === 'clear';
    if (!this.clear) this.timer = setTimeout(() => this.saved(), WEATHER_TIMING.renew * 1000);
  }
}
