// GET /characters/:character_id/mod-settings (C6): `si` has a table for 夏装; the other characters' packages have none.
import type { ModSettingsTable } from '../pages/character/modSettingsTable';
import { BOARD_SUMMER_SETTINGS, CHARACTERS, MOD_SETTINGS } from './fixtures';
import type { MockRoute } from './types';

const modRoute = (known: (id: string) => boolean, appearances: (id: string) => ModSettingsTable['appearances']): MockRoute => ({
  method: 'GET',
  path: '/characters/:character_id/mod-settings',
  handler: ({ params }) => {
    const id = params.character_id ?? '';
    if (!known(id)) return { status: 404, body: { error: 'unknown_character' } };
    return {
      status: 200,
      body: { character: id, package_key: `${id}@1.0.0#0`, schema: 'endfield-mod-settings/v1', appearances: appearances(id) },
    };
  },
});

export const routes: MockRoute[] = [modRoute((id) => CHARACTERS.some((c) => c.id === id), (id) => MOD_SETTINGS[id] ?? {})];

/** `board=1`: 祀's 夏装 has the mockup's six switches. */
export const boardModRoutes: MockRoute[] = [modRoute((id) => id === 'si', () => ({ ...MOD_SETTINGS.si, imported_summer: { settings: BOARD_SUMMER_SETTINGS } }))];
