import type { OnboardingState } from '../bridge/protocol';
import { CHARACTERS, pick } from './fixtures';

// The first-run guide.

export const ONBOARDING_STEPS: Array<Omit<OnboardingState['steps'][number], 'result'>> = [
  { id: 1, number: '01', title: '欢迎' },
  { id: 2, number: '02', title: '角色' },
  { id: 3, number: '03', title: '对话' },
  { id: 4, number: '04', title: '声音' },
  { id: 5, number: '05', title: '完成' },
];

export const ONBOARDING_PROFILE = { characterName: pick(CHARACTERS, 'si').name };
