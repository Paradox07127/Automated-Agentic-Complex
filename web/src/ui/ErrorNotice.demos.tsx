import type { ErrorNoticeProps } from './ErrorNotice';

export const ErrorNoticeDemos: Array<{ name: string; props: ErrorNoticeProps }> = [
  { name: 'known', props: { failure: { code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in D:\\Characters\\si' }, onRetry: () => {}, onReimport: () => {} } },
  {
    name: 'unknown',
    props: {
      failure: { code: 'bundle_mismatch', detail: 'Bundle hash does not match' },
      component: 'renderer',
      title: '切换至 示例丙 未完成',
    },
  },
  { name: 'warning', props: { failure: { code: 'switching' } } },
  { name: 'inline', props: { failure: { code: 'host_exit', detail: 'error: Invalid(reason: "unexpected_keys")' }, inline: true } },
];
