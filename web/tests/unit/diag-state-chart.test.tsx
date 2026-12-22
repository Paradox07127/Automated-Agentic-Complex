// 行为决策's state chart: the line under it reads the moment the cursor is on.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { BEHAVIOR } from '../../src/features/character/labels';
import { DAY, HOUR } from '../../src/domain/units';
import { StateDecisionChart, type StateDecisionChartProps } from '../../src/pages/diag/StateDecisionChart';
import { NOW } from '../../src/mock/fixtures';
import '../../src/i18n';

afterEach(cleanup);

const T0 = NOW - DAY;
const chart = (p: Partial<StateDecisionChartProps>) =>
  render(<StateDecisionChart log={[]} causes={[]} beats={[]} t0={T0} t1={NOW} step={3} pick={null} onPick={() => {}} label="状态" {...p} />);
const line = () => document.querySelector('[aria-live="polite"]')?.textContent ?? '';

it('before the first logged change the line reads no energy or mood, and no cursor dot is drawn where no curve is', () => {
  chart({ log: [{ at: T0 + HOUR, energy: 0.5, valence: 0.1, cause: null }, { at: T0 + 2 * HOUR, energy: 0.4, valence: 0, cause: null }], pick: T0 + HOUR / 2 });
  expect(line()).not.toContain('精力');
  expect(document.querySelector('[class*="curDot"]')).toBeNull();
});

it('a picked decision is the one the line names, though another follows within the cursor\'s reach', () => {
  const a = { id: 'a', at: NOW - 6 * HOUR, chosen: 'fidget', source: 'rules' as const };
  const b = { id: 'b', at: a.at + 100_000, chosen: 'yawn', source: 'rules' as const };
  chart({ beats: [a, b], pick: a.at });
  expect(line()).toContain(BEHAVIOR.fidget);
  expect(line()).not.toContain(BEHAVIOR.yawn);
});

it('a picked cause is the one the line names, though another precedes it within the cursor\'s reach', () => {
  const y = { attr: 'energy' as const, cause: 'y_cause', delta: -0.2, at: NOW - 6 * HOUR };
  const x = { attr: 'energy' as const, cause: 'x_cause', delta: 0.1, at: y.at - 100_000 };
  chart({ causes: [x, y], pick: y.at });
  expect(line()).toContain('y_cause');
  expect(line()).not.toContain('x_cause');
});

it('the sleepy line sits where character_state.py makes the behavior tick sleepy', () => {
  const src = readFileSync(resolve(process.cwd(), '../agent/agentd/character/character_state.py'), 'utf-8');
  const sleepy = Number(/^TIRED, SLEEPY, LIVELY = [\d.]+, ([\d.]+), /m.exec(src)![1]);
  chart({});
  expect(screen.getByText(`困倦 ${sleepy}`)).toBeTruthy();
});
