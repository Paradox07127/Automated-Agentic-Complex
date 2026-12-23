// The 天气 rows against a fake link.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LinkEvent } from '../src/main/renderer/link.ts';
import { WeatherDriver } from '../src/main/renderer/weather.ts';

test('the saved weather goes out at a save, before it runs out and at each hello; back to clear it goes once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: unknown[] = [], settings: Record<string, unknown> = { render_weather: 'snow' };
  let listener: (e: LinkEvent) => void = () => {};
  const driver = new WeatherDriver({ settings: () => settings, log: () => {},
    link: { connected: true, currentCharacter: 'aster', sendSetPresentation: (_req, _character, input) => { sent.push(input.weather); return true; },
      on: (l) => { listener = l; return () => {}; } } });
  const hello = () => listener({ kind: 'character', event: { kind: 'current', id: 'aster' } });
  const snow = { condition: 'snow', intensity: 0.6 };
  driver.saved();
  t.mock.timers.tick(3_000_000);
  listener({ kind: 'lost', reason: 'eof' });
  t.mock.timers.tick(4_000_000);
  hello();
  assert.deepEqual(sent, [snow, snow, snow]);
  settings.render_weather = 'clear';
  driver.saved();
  hello();
  t.mock.timers.tick(4_000_000);
  assert.deepEqual(sent.slice(3), [{ condition: 'clear', intensity: 0 }]);
});
