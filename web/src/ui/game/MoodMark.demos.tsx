import { moodWord, type MoodKey, type MoodMarkProps } from './MoodMark';

const MOODS: MoodKey[] = ['troubled', 'asking', 'thinking', 'busy', 'asleep', 'normal', 'happy', 'sad', 'surprised', 'sleepy', 'low'];

export const MoodMarkDemos: Array<{ name: string; props: MoodMarkProps }> = MOODS.map((mood) => ({ name: mood, props: { mood, label: moodWord(mood) } }));
