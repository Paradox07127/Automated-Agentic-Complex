import type { SideKVProps } from './SideKV';

export const SideKVDemos: Array<{ name: string; props: SideKVProps }> = [
  { name: 'place', props: { look: 'place', items: [{ key: '顶栏', value: '角色操作时出现「操作电脑」横幅' }, { key: '其他', value: '没有常驻按钮，在对话或任务里让角色做' }] } },
  { name: 'place-dim', props: { look: 'place', dim: true, items: [{ key: '对话页', value: '整页' }] } },
  { name: 'facts', props: { look: 'facts', items: [{ key: '系统权限', value: '不需要' }, { key: '会往外送', value: '截图' }, { key: '花费', value: '模型用量较高' }] } },
];
