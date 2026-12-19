import { Btn } from '../Btn';
import { KV } from '../KV';
import type { PopProps } from './Pop';

export const PopDemos: Array<{ name: string; props: PopProps }> = [
  {
    name: 'yellow',
    props: {
      open: true,
      title: '导入角色包',
      children: (
        <KV
          items={[
            { key: '包能读出来', value: '祀 1.2.106' },
            { key: '已装的版本', value: '1.2.105，会替换' },
          ]}
        />
      ),
      actions: (
        <>
          <Btn variant="secondary">取消</Btn>
          <Btn variant="primary">导入并替换</Btn>
        </>
      ),
    },
  },
  {
    name: 'dark',
    props: {
      open: true,
      head: 'dark',
      width: 340,
      title: '快捷键',
      children: (
        <KV
          items={[
            { key: '快速输入', value: '⌃ ⌥ Space' },
            { key: '按住说话', value: '右 ⌥' },
            { key: '搜索', value: '⌘ K' },
          ]}
        />
      ),
    },
  },
  {
    name: 'long-title',
    props: {
      open: true,
      width: 340,
      title: '把「整理本周提交周报并按项目分组发给我」的产物换成第二版吗',
      children: <p>第一版留在交付记录里。</p>,
      actions: (
        <>
          <Btn variant="secondary">先不换</Btn>
          <Btn variant="primary">换成第二版</Btn>
        </>
      ),
    },
  },
  {
    name: 'long-body',
    props: {
      open: true,
      head: 'dark',
      width: 540,
      title: '本轮读取的文件',
      children: (
        <ol>
          {Array.from({ length: 24 }, (_, i) => (
            <li key={i}>~/Documents/账单/2026-10/收据-{String(i + 1).padStart(2, '0')}.pdf</li>
          ))}
        </ol>
      ),
      actions: <Btn variant="primary">完成</Btn>,
    },
  },
];
