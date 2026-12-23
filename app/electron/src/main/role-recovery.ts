import { knownFailure } from '../common/agentd.ts';
import { i18n } from '../common/i18n.ts';
import type { Config } from '../common/config.ts';
import type { ToolResult } from './ops/context.ts';
import { lastCharacter, saveLastCharacter } from './placement/store.ts';
import { asObject, errorText } from '../../../../protocol/ui-bridge/values.mts';

type StartupConfig = Pick<Config, 'characterCatalog' | 'damagedCharacters'>;
/** character_tool.py with `args`. */
type RunCharacterTool = (args: string[]) => Promise<ToolResult>;

/** Whether `id` may start: false when the catalog or `character_tool startup` reports its package damaged; throws when the
 *  check does not finish. */
export async function verifyStartupRole(c: StartupConfig, id: string, run: RunCharacterTool): Promise<boolean> {
  const damaged = c.damagedCharacters?.includes(id) === true;
  if (c.characterCatalog === null) return !damaged;
  const reply = await run(['startup', '--catalog', c.characterCatalog, '--character', id]);
  if (reply.status !== 0) throw new Error(reply.stderr || i18n.t('appMain:role.checkUnfinished'));
  const value = asObject(JSON.parse(reply.last))?.character;
  if (value === null) return false;
  if (value !== id) throw new Error(i18n.t('appMain:role.checkMismatch'));
  return !damaged;
}

/** The role the app starts without, waiting for recovery: `selected` when its package is damaged, else null. A check that
 *  does not finish leaves the catalog's verdict: a healthy install still starts. */
export async function blockedStartupRole(c: StartupConfig, selected: string, run: RunCharacterTool,
  log: (line: string) => void): Promise<string | null> {
  if (selected === '') return null;
  try {
    return await verifyStartupRole(c, selected, run) ? null : selected;
  } catch (error) {
    log(`character ${selected} startup check unknown: ${errorText(error)}`);
    return c.damagedCharacters?.includes(selected) === true ? selected : null;
  }
}

export type RoleRecovery = { ok: true } | { ok: false; stage: 'prepare'; reason: string; detail?: string };

/** Remembers `id` and has `restart` start agentd and the renderer again, which launch as the last character. */
export async function activateRole(id: string, c: StartupConfig & Pick<Config, 'supportDir'>, run: RunCharacterTool,
  restart: () => void): Promise<RoleRecovery> {
  try {
    if (!await verifyStartupRole(c, id, run)) return { ok: false, stage: 'prepare', reason: 'invalid_package' };
  } catch (error) {
    const detail = errorText(error), code = detail.split(':')[0]!.trim();
    return { ok: false, stage: 'prepare', reason: knownFailure(code) ? code : 'internal_error', detail };
  }
  saveLastCharacter(c.supportDir, id);
  if (lastCharacter(c.supportDir) !== id) return { ok: false, stage: 'prepare', reason: 'role_not_saved' };
  restart();
  return { ok: true };
}
