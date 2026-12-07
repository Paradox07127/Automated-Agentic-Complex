import { IconBtn } from './IconBtn';
import { TableHead, TableRow, TableCell, type TableProps } from './Table';

const RUNS = [
  { id: 'r1', task: '汇总 10 月开销表', state: '进行中', turns: 14, tokens: '38,210', dur: '18:02' },
  { id: 'r2', task: '整理本周提交说明', state: '完成', turns: 6, tokens: '9,884', dur: '3:41' },
  { id: 'r3', task: '检查发票重复项', state: '失败', turns: 3, tokens: '2,107', dur: '0:52' },
  { id: 'r4', task: '更新家庭预算模板', state: '完成', turns: 9, tokens: '15,330', dur: '7:15' },
  { id: 'r5', task: '下载银行流水', state: '待处理', turns: 2, tokens: '1,046', dur: '0:31' },
  { id: 'r6', task: '归档 9 月收据', state: '完成', turns: 5, tokens: '6,412', dur: '2:58' },
  { id: 'r7', task: '对比两份报价单', state: '完成', turns: 7, tokens: '11,905', dur: '5:20' },
  { id: 'r8', task: '提醒续费域名', state: '取消', turns: 1, tokens: '388', dur: '0:09' },
];

const runTable = (count: number, menu: boolean) => ({
  label: '运行记录',
  head: (
    <TableHead menu={menu}>
      <TableCell head>任务</TableCell>
      <TableCell head>状态</TableCell>
      <TableCell head num>
        轮次
      </TableCell>
      <TableCell head num>
        tokens
      </TableCell>
      <TableCell head num>
        用时
      </TableCell>
    </TableHead>
  ),
  children: RUNS.slice(0, count).map((r) => (
    <TableRow key={r.id} id={r.id} menu={menu ? <IconBtn icon="more" label={`${r.task}的更多操作`} size="sm" /> : undefined}>
      <TableCell>{r.task}</TableCell>
      <TableCell>{r.state}</TableCell>
      <TableCell num>{r.turns}</TableCell>
      <TableCell num>{r.tokens}</TableCell>
      <TableCell num>{r.dur}</TableCell>
    </TableRow>
  )),
});

export const TableDemos: Array<{ name: string; props: TableProps }> = [
  { name: 'runs', props: { ...runTable(5, true), selected: 'r2' } },
  { name: 'sticky', props: { ...runTable(8, true), maxHeight: 200 } },
  { name: 'plain', props: runTable(3, false) },
];
