import { Btn } from '../Btn';
import { Icon } from '../Icon';
import { Pill } from '../Pill';
import { RoundKey } from './RoundKey';
import { FormationMark } from './FormationMark';
import type { PkgHeadProps, PkgRowProps } from './PkgRow';

export const PkgHeadDemos: Array<{ name: string; props: PkgHeadProps }> = [
  {
    name: 'kit',
    props: {
      back: <RoundKey kind="back" size={32} label="返回" onClick={() => undefined} />,
      title: '全部角色',
      total: (
        <>
          共占用 <b>833 MB</b>
        </>
      ),
      children: (
        <Btn variant="primary" size="sm">
          导入角色包…
        </Btn>
      ),
    },
  },
];

export const PkgRowDemos: Array<{ name: string; props: PkgRowProps }> = [
  {
    name: 'current',
    props: { head: <Icon name="user" size={32} />, mark: <FormationMark />, name: '祀', en: 'JSSPSI', version: '1.2.105', sub: '10.02 装上', own: '外观 4 套 │ 导入动作 2 个', tags: <Pill tone="neutral">在桌面</Pill>, size: '411 MB', open: { onClick: () => undefined } },
  },
  {
    name: 'acts',
    props: {
      head: <Icon name="user" size={32} />,
      name: '佩丽卡',
      en: 'PELICA',
      version: '1.0.3',
      sub: '09.18 装上',
      own: '外观 1 套',
      size: '276 MB',
      open: { onClick: () => undefined },
      acts: (
        <>
          <Btn size="sm">导出</Btn>
          <Btn size="sm">卸载…</Btn>
        </>
      ),
    },
  },
  {
    name: 'bad',
    props: { name: '未命名角色包', en: 'UNKNOWN', version: '—', size: '—', bad: true, tags: <Pill tone="warn">角色包损坏</Pill> },
  },
  {
    name: 'pick',
    props: { head: <Icon name="user" size={32} />, name: '陈千语', en: 'CHEN', version: '1.1.0', size: '146 MB', pick: { checked: true, onChange: () => undefined, label: '陈千语' } },
  },
];
