import type { AlertTipProps } from './AlertTip';

export const AlertTipDemos: Array<{ name: string; props: AlertTipProps }> = [
  {
    name: 'default',
    props: {
      children: (
        <>
          <span className="num">14:20</span> 整理失败：模型没有返回
        </>
      ),
      label: '出事的工位：3',
      onClick: () => undefined,
    },
  },
  { name: 'pointed', props: { children: '截图额度已满，只读窗口文字', label: '出事的工位：1', pointAt: '24px', onClick: () => undefined } },
];
