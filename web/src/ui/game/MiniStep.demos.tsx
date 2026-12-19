import type { MiniStepProps } from './MiniStep';

export const MiniStepDemos: Array<{ name: string; props: MiniStepProps }> = [{ name: 'weight', props: { label: '权重', value: 3, min: 1, max: 100, onChange: () => undefined } }];
