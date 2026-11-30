// 角色页 声线 → 语音记录: the fixed lines to listen to, by situation, in the voice's language.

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

const LINES: Record<VoiceLanguage, Record<string, string>> = {
  zh: {
    morning: '早上好。今天的日程我已经帮你理过一遍了。',
    poke: '嗯？有事找我的话，直接说就好。',
    sitting: '已经连续工作一个半小时了，起来走两步吧。',
    night: '这么晚还没休息……那我陪你把这件事做完。',
    done: '处理好了，结果放在你刚才打开的那个文件夹里。',
    due: '三点的会议还有五分钟开始。',
    approve: '这一步要动到你的文件，确认一下再继续？',
  },
  ja: {
    morning: 'おはよう。今日の予定は、もう整理しておいたよ。',
    poke: 'ん？用があるなら、遠慮なく言ってね。',
    sitting: 'もう一時間半も続けて作業してるよ。少し歩いてきたら？',
    night: 'こんな時間までまだ起きてるの……じゃあ、これが終わるまで付き合うね。',
    done: '終わったよ。結果はさっき開いてたフォルダに入れておいた。',
    due: '三時の会議まで、あと五分だよ。',
    approve: 'この手順はあなたのファイルに触れるけど、確認してから進めていい？',
  },
};

const GROUPS: Array<{ key: string; name: string; lines: Array<[id: string, label: string]> }> = [
  { key: 'daily', name: '日常', lines: [['morning', '早安'], ['poke', '被点击'], ['sitting', '久坐提醒'], ['night', '深夜']] },
  { key: 'work', name: '工作', lines: [['done', '任务完成'], ['due', '到点提醒'], ['approve', '需要批准']] },
];

/** The voice's language from GET /characters/:id/voice; anything but Japanese reads the Chinese lines. */
export const voiceLanguage = (language: string | null): VoiceLanguage => (language?.toLowerCase().startsWith('ja') ? 'ja' : 'zh');

export function voiceLines(language: VoiceLanguage): VoiceLineGroup[] {
  return GROUPS.map((g) => ({ key: g.key, name: g.name, lines: g.lines.map(([id, label]) => ({ id, label, text: LINES[language][id] ?? '' })) }));
}
