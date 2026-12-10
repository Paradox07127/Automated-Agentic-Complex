import { Btn } from './Btn';
import type { DialogProps } from './Dialog';
import styles from './Dialog.module.css';

const field = (label: string, value: string) => (
  <label className={styles.demoField}>
    <span>{label}</span>
    <input defaultValue={value} />
  </label>
);

export const DialogDemos: Array<{ name: string; props: DialogProps }> = [
  {
    name: 'create',
    props: {
      open: true,
      title: '派发任务',
      children: (
        <>
          {field('任务', '汇总 10 月开销表')}
          {field('工作目录', '~/Documents/账单')}
        </>
      ),
      footer: (
        <>
          <Btn variant="secondary">取消</Btn>
          <Btn variant="primary">派发</Btn>
        </>
      ),
    },
  },
  {
    name: 'confirm',
    props: {
      open: true,
      danger: true,
      title: '停止「汇总 10 月开销表」？',
      children: <p>已写出的产物保留，停止后不能继续执行。</p>,
      footer: (
        <>
          <Btn variant="secondary">不停止</Btn>
          <Btn variant="danger">停止任务</Btn>
        </>
      ),
    },
  },
  {
    name: 'long',
    props: {
      open: true,
      title: '本轮读取的文件',
      children: (
        <ol>
          {Array.from({ length: 24 }, (_, i) => (
            <li key={i}>~/Documents/账单/2026-10/收据-{String(i + 1).padStart(2, '0')}.pdf</li>
          ))}
        </ol>
      ),
      footer: <Btn variant="primary">完成</Btn>,
    },
  },
];
