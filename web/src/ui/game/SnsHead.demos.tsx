import { MoreMenu } from './MoreMenu';
import type { SnsHeadProps } from './SnsHead';

// The board's chat title strip: the default topic with her name and its line count.
export const SnsHeadDemos: Array<{ name: string; props: SnsHeadProps }> = [{ name: 'topic', props: { title: '日常', meta: '祀 │ 33 条', menu: <MoreMenu label="管理「日常」" items={[{ kind: 'item', label: '重命名' }]} /> } }];
