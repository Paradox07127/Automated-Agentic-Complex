import { parseJson } from '../../common/json.ts';
import type { ModReceipt, ModValues } from '../../common/looks.ts';
import type { StreamEvent } from '../../common/page.ts';
import type { HostLink } from '../renderer/link.ts';
import type { AvatarLooks } from '../renderer/looks.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { slip } from '../log.ts';

interface LooksCommandOptions {
  looks: Pick<AvatarLooks, 'setAppearance' | 'saveModSettings' | 'modSettings'>;
  link: Pick<HostLink, 'currentCharacter' | 'currentAppearance'>;
  post(path: string, body: unknown): Promise<{ status: number }>;
  log(line: string): void;
}

/** agentd's `/feed` `looks` event: her own change of appearance or one appearance's mod switches, checked by agentd
 *  against `character`; with neither, only the question what she wears. `switches`: every switch her package has there → its values. */
interface FeedLooks {
  request_id: string;
  character: string;
  appearance?: string;
  mod_settings?: { appearance: string; values: ModValues; switches: Record<string, number[]> };
}

async function run(o: LooksCommandOptions, c: FeedLooks): Promise<void> {
  const character = o.link.currentCharacter;
  let reason: string | null = !c.character ? 'unreadable' : character === null ? 'no_character' : c.character !== character ? 'character_changed' : null;
  let drawn: ModReceipt | null = null;
  if (character !== null && reason === null) {
    try {
      if (c.appearance !== undefined) await o.looks.setAppearance(c.appearance);
      if (c.mod_settings !== undefined) {
        const { appearance, values, switches } = c.mod_settings;
        // The switches she leaves out keep what the user or she chose before. The renderer refuses a set with one her package lacks:
        // saveModSettings keeps those.
        const chosen = Object.entries(o.looks.modSettings(character)[appearance] ?? {}).filter(([id, value]) => switches[id]?.includes(value));
        drawn = await o.looks.saveModSettings(character, appearance, { ...Object.fromEntries(chosen), ...values });
      }
    } catch (error) {
      reason = errorText(error).slice(0, 200);
      slip(error);
    }
  }
  const now = o.link.currentCharacter, appearance = o.link.currentAppearance;
  const values = drawn !== null && drawn.appearance === appearance ? drawn.values
    : now !== null && appearance !== null ? o.looks.modSettings(now)[appearance] ?? {} : {};
  const { status } = await o.post('/shell/receipts',
    { request_id: c.request_id, ok: reason === null, ...(reason === null ? {} : { reason }), result: { appearance, values } });
  o.log(`FEED looks request=${c.request_id} ok=${reason === null}${reason === null ? '' : ` reason=${reason}`} receipt=${status}`);
}

export function looksCommands(o: LooksCommandOptions): (e: StreamEvent) => void {
  let queue = Promise.resolve();
  return (e) => {
    if (e.event !== 'looks') return;
    const c = asObject(parseJson(e.data)) as FeedLooks | null;
    if (!c?.request_id || !c.character) o.log('FEED looks unreadable');
    if (!c?.request_id) return;
    queue = queue.then(() => run(o, c)).catch((error: unknown) =>
      o.log(`FEED looks request=${c.request_id} failed: ${errorText(error)}`));
  };
}
