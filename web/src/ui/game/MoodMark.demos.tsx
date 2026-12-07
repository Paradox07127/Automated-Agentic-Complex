import type { MoodKey } from '../../surfaces/desktop/tags/presence';
import { MOOD_WORD, type MoodMarkProps } from './MoodMark';

export const MoodMarkDemos: Array<{ name: string; props: MoodMarkProps }> = (Object.keys(MOOD_WORD) as MoodKey[]).map((mood) => ({ name: mood, props: { mood } }));
