// Which 总览 row stands for each process, service and plug-in, and whose row an error record belongs to. The tables are
// exhaustive by type: a new process, service or plug-in does not compile until it has a row here.
import type { FailureComponent } from '../../../../protocol/errors/errors.generated.ts';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import type { ServiceId } from '../../../../protocol/ui-bridge/shell.mts';
import type { ErrorRecordRow } from '../../bridge/logs';
import type { UsagePartId } from '../../bridge/protocol';
import type { RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import { failureEntry } from '../../domain/errorText';
import i18next from '../../i18n';
import type { IconName } from '../../ui';

interface RowSpec {
  /** A part the app stands on, or a feature. */
  group: 'service' | 'feature';
  icon: IconName;
  name: () => string;
  /** It hangs off the row above that hangs off none. */
  child?: true;
}

const plugin = (id: PluginId) => () => i18next.t(`plugins:${id}`);
const service = (id: 'tts_api' | 'tts_openai' | 'tts_breeze' | 'llm') => () => i18next.t(`diag:process.service.${id}.name`);

/** Every row, in list order. */
export const ROWS = {
  agentd: { group: 'service', icon: 'data', name: () => i18next.t('diag:shared.agentd') },
  runtime: { group: 'service', icon: 'kernel', name: () => i18next.t('diag:overview.runtime.name'), child: true },
  llm: { group: 'service', icon: 'sync', name: service('llm'), child: true },
  voice: { group: 'service', icon: 'voice', name: plugin('voice'), child: true },
  tts_api: { group: 'service', icon: 'sync', name: service('tts_api'), child: true },
  tts_openai: { group: 'service', icon: 'sync', name: service('tts_openai'), child: true },
  tts_breeze: { group: 'service', icon: 'sync', name: service('tts_breeze'), child: true },
  avatar: { group: 'service', icon: 'user', name: () => i18next.t('diag:overview.avatar.name'), child: true },
  shell: { group: 'service', icon: 'monitor', name: () => i18next.t('diag:overview.shell.name') },
  helper: { group: 'service', icon: 'tool', name: () => i18next.t('diag:overview.helper.name'), child: true },
  personal_agent: { group: 'feature', icon: 'g-task', name: plugin('personal_agent') },
  computer_use: { group: 'feature', icon: 'operate', name: plugin('computer_use') },
  screen_reading: { group: 'feature', icon: 'read', name: plugin('screen_reading') },
  screen_awareness: { group: 'feature', icon: 'awareness', name: plugin('screen_awareness') },
  watch_together: { group: 'feature', icon: 'watch', name: plugin('watch_together') },
  screen_live: { group: 'feature', icon: 'together', name: plugin('screen_live') },
  daily_brief: { group: 'feature', icon: 'report', name: plugin('daily_brief') },
  coding_sessions: { group: 'feature', icon: 'terminal', name: plugin('coding_sessions') },
  external_access: { group: 'feature', icon: 'connect', name: plugin('external_access') },
  motion_generation: { group: 'feature', icon: 'motion-new', name: plugin('motion_generation') },
  motion_capture: { group: 'feature', icon: 'mocap', name: plugin('motion_capture') },
  dance: { group: 'feature', icon: 'dance', name: plugin('dance') },
  card_game: { group: 'feature', icon: 'cards', name: plugin('card_game') },
  water_play: { group: 'feature', icon: 'drone', name: plugin('water_play') },
  garment_pull: { group: 'feature', icon: 'hand', name: plugin('garment_pull') },
  game_dailies: { group: 'feature', icon: 'dailies', name: plugin('game_dailies') },
} satisfies Record<string, RowSpec>;

export type RowId = keyof typeof ROWS;
export const ROW_IDS = Object.keys(ROWS) as RowId[];

/** A process of the app: the shell's own word on it, or a reading of `supervisor.usage`. */
export type ProcKey = UsagePartId | keyof RuntimeSnapshot['processes'];

/** The row each process is on; a voice service has its own only while the app runs it here. */
export const PROCESS_ROW: Readonly<Record<ProcKey, RowId>> = {
  agentd: 'agentd',
  avatar: 'avatar',
  shell: 'shell',
  helper: 'helper',
  voice: 'voice',
  voiceText: 'voice',
  tts_api: 'tts_api',
  tts_openai: 'tts_openai',
  tts_breeze: 'tts_breeze',
  motion: 'motion_generation',
  mocap: 'motion_capture',
  llm: 'llm',
};

/** The row that says whether a service at an address answers. */
export const SERVICE_ROW: Readonly<Record<ServiceId, RowId>> = {
  tts_api: 'voice',
  tts_openai: 'voice',
  tts_breeze: 'voice',
  motion: 'motion_generation',
  mocap: 'motion_capture',
  llm: 'llm',
};

/** AI 对话 is as well as the engine that answers, so it is on the engine's row. */
export const PLUGIN_ROW: Readonly<Record<PluginId, RowId>> = {
  light_ai: 'runtime',
  voice: 'voice',
  personal_agent: 'personal_agent',
  computer_use: 'computer_use',
  motion_generation: 'motion_generation',
  motion_capture: 'motion_capture',
  dance: 'dance',
  card_game: 'card_game',
  water_play: 'water_play',
  garment_pull: 'garment_pull',
  game_dailies: 'game_dailies',
  coding_sessions: 'coding_sessions',
  external_access: 'external_access',
  screen_reading: 'screen_reading',
  screen_live: 'screen_live',
  watch_together: 'watch_together',
  screen_awareness: 'screen_awareness',
  daily_brief: 'daily_brief',
};

/** The row an address's `item` names, of those `shown`: a row, a process, a service or a plug-in. */
export function rowOfItem(item: string, shown: (id: RowId) => boolean): RowId | null {
  const rows = [item, PROCESS_ROW[item as ProcKey], SERVICE_ROW[item as ServiceId], PLUGIN_ROW[item as PluginId]];
  return ROW_IDS.find((id) => rows.includes(id) && shown(id)) ?? null;
}

const PART_ROW: Readonly<Record<FailureComponent, RowId>> = {
  agentd: 'agentd',
  renderer: 'avatar',
  preview: 'avatar',
  library: 'avatar',
  provider: 'runtime',
  shell: 'shell',
  import: 'shell',
  helper: 'helper',
};
/** Names only the shell's error.jsonl uses (app/electron/src/common/error-record.ts). */
const RECORD_ROW: Readonly<Record<string, RowId>> = { host: 'avatar', 'renderer-link': 'avatar', tts: 'voice' };
/** The calls of one feature alone, by a bridge op's part before the dot or an agentd route's first part. */
const CALL_ROW: Readonly<Record<string, RowId>> = {
  mocap: 'motion_capture',
  motion: 'motion_generation',
  mmd: 'dance',
  dances: 'dance',
  computerUse: 'computer_use',
  voice: 'voice',
  speech: 'voice',
  play: 'card_game',
  water: 'water_play',
  dailies: 'game_dailies',
  live: 'screen_live',
  watch: 'watch_together',
  attention: 'screen_awareness',
  'task-understanding': 'screen_awareness',
  episodes: 'daily_brief',
  agent: 'personal_agent',
  sessions: 'coding_sessions',
  integration: 'external_access',
  pilots: 'external_access',
};

/** Whose row an error record belongs to: what its code names, then the route or op that failed, then the part that wrote it. */
export function rowOfError(r: Pick<ErrorRecordRow, 'component' | 'code' | 'req'>): RowId {
  const entry = failureEntry(r.code);
  const fixes: readonly string[] = entry?.actions ?? [];
  if (RECORD_ROW[r.component]) return RECORD_ROW[r.component]!;
  if (fixes.includes('retest_voice')) return 'voice';
  if (fixes.includes('retest_model') || fixes.includes('open_kernel')) return 'runtime';
  const own = r.req && CALL_ROW[r.req.replace(/^\w+ \//, '').split(/[./]/)[0]!];
  if (own) return own;
  return PART_ROW[(entry?.component ?? r.component) as FailureComponent] ?? 'shell';
}
