import { TableHead, TableRow, TableCell, type TableProps } from './Table';

const RUNS = [
  ['r1', '汇总 10 月开销表', '进行中'],
  ['r2', '整理本周提交说明', '完成'],
  ['r3', '检查发票重复项', '失败'],
];

export const TableDemos: Array<{ name: string; props: TableProps }> = [
  {
    name: 'runs',
    props: {
      label: '运行记录',
      selected: 'r2',
      head: (
        <TableHead>
          <TableCell head>任务</TableCell>
          <TableCell head>状态</TableCell>
        </TableHead>
      ),
      children: RUNS.map(([id, task, state]) => (
        <TableRow key={id} id={id!}>
          <TableCell>{task}</TableCell>
          <TableCell>{state}</TableCell>
        </TableRow>
      )),
    },
  },
];
