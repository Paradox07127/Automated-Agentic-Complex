import type { PlanStep, StepStatus } from '../domain';
import type { SegMeterProps } from './SegMeter';

const step = (text: string, status: StepStatus): PlanStep => ({ text, status, since: null });
const many = (n: number, done: number): PlanStep[] => Array.from({ length: n }, (_, i) => step(`第 ${i + 1} 步`, i < done ? 'completed' : i === done ? 'in_progress' : 'pending'));

export const SegMeterDemos: Array<{ name: string; props: SegMeterProps }> = [
  { name: 'plan', props: { steps: [step('读取 10 月账单', 'completed'), step('按类别归类', 'completed'), step('汇总金额', 'in_progress'), step('生成开销表', 'pending'), step('自检', 'pending')] } },
  { name: 'waiting', props: { category: 'neutral', size: 'mini', steps: [step('改代码', 'completed'), step('跑测试', 'waiting'), step('提交', 'pending')] } },
  { name: 'waiting-main', props: { category: 'neutral', steps: [step('改代码', 'completed'), step('跑测试', 'waiting'), step('提交', 'pending')] } },
  { name: 'failed', props: { steps: [step('下载索引', 'completed'), step('解析资源', 'failed'), step('写入报告', 'pending')] } },
  { name: 'snapshot', props: { snapshot: 'unknown', steps: [step('一', 'pending'), step('二', 'pending'), step('三', 'pending')] } },
  { name: 'complete', props: { snapshot: 'complete', steps: [step('一', 'pending'), step('二', 'pending'), step('三', 'pending'), step('四', 'pending')] } },
  { name: 'zero', props: { steps: [step('读取', 'pending'), step('整理', 'pending'), step('输出', 'pending')] } },
  { name: 'over-16', props: { steps: many(22, 9) } },
  { name: 'desk-over-12', props: { size: 'desk', steps: many(14, 5) } },
  { name: 'desk', props: { size: 'desk', category: 'neutral', steps: many(6, 2) } },
];
