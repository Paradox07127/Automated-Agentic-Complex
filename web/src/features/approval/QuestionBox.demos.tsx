import { NOW, pick, QUESTIONS } from '../../mock/fixtures';
import { Q1 } from '../../mock/fixtures/ids';
import type { QuestionBoxProps } from './QuestionBox';

export const QuestionBoxDemos: Array<{ name: string; props: QuestionBoxProps }> = [{ name: 'default', props: { question: pick(QUESTIONS, Q1), now: NOW, onAnswer: () => {} } }];
