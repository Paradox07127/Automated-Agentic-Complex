import type { ErrorNoticeProps } from './ErrorNotice';

export const ErrorNoticeDemos: Array<{ name: string; props: ErrorNoticeProps }> = [
  { name: 'known', props: { failure: { code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in D:\\Characters\\si' }, onRetry: () => {} } },
  { name: 'unknown', props: { failure: { code: 'bundle_mismatch', detail: 'Bundle hash does not match' }, component: 'renderer' } },
  { name: 'warning', props: { failure: { code: 'switching' } } },
];
