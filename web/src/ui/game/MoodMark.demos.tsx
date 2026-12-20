import { MOOD_WORD, type MoodKey, type MoodMarkProps } from './MoodMark';

export const MoodMarkDemos: Array<{ name: string; props: MoodMarkProps }> = (Object.keys(MOOD_WORD) as MoodKey[]).map((mood) => ({ name: mood, props: { mood, label: MOOD_WORD[mood] } }));
