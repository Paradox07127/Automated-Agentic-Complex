// 角色页 声线 → 语音记录: the fixed lines to listen to, by situation, in the voice's language.
import i18next from '../../i18n';
import { LINES } from './voiceSamples';

export interface VoiceLine {
  id: string;
  /** The situation, in the UI's language. */
  label: string;
  text: string;
}

export interface VoiceLineGroup {
  key: string;
  name: string;
  lines: VoiceLine[];
}

export type VoiceLanguage = 'zh' | 'ja';

type LineId = keyof (typeof LINES)['zh'];

const GROUPS: ReadonlyArray<{ key: 'daily' | 'work'; lines: LineId[] }> = [
  { key: 'daily', lines: ['morning', 'poke', 'sitting', 'night'] },
  { key: 'work', lines: ['done', 'due', 'approve'] },
];

/** The voice's language from GET /characters/:id/voice; anything but Japanese reads the Chinese lines. */
export const voiceLanguage = (language: string | null): VoiceLanguage => (language?.toLowerCase().startsWith('ja') ? 'ja' : 'zh');

export function voiceLines(language: VoiceLanguage): VoiceLineGroup[] {
  return GROUPS.map((g) => ({
    key: g.key,
    name: i18next.t(`character:voiceLines.group.${g.key}`),
    lines: g.lines.map((id) => ({ id, label: i18next.t(`character:voiceLines.line.${id}`), text: LINES[language][id] })),
  }));
}
