import type { FitAddProps, FitCellProps } from './FitCell';

// A grey figure on a darker ground stands in for a wardrobe thumbnail.
const FIT = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 150 128"><rect width="150" height="128" fill="#6a6a68"/><circle cx="75" cy="38" r="18" fill="#c9c9c6"/><path d="M45 128q4-58 30-62t30 62z" fill="#c9c9c6"/></svg>')}`;

export const FitCellDemos: Array<{ name: string; props: FitCellProps }> = [
  { name: 'own', props: { thumb: FIT, label: '日常', source: 'own' } },
  { name: 'worn-mod', props: { thumb: FIT, label: '夏装', source: 'imported', mark: 'MOD', pressed: true } },
  { name: 'no-thumb', props: { label: '制服', source: 'own' } },
  { name: 'long-pending', props: { thumb: FIT, label: '夏日泳装（导入的很长的名字）', source: 'imported', mark: 'MOD', pending: true } },
];

export const FitAddDemos: Array<{ name: string; props: FitAddProps }> = [
  { name: 'rest', props: { label: '导入外观模组', onClick: () => undefined } },
  { name: 'running', props: { label: '导入外观模组', progress: 0.42, onClick: () => undefined } },
];
