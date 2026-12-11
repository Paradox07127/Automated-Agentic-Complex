// Rows show their state as a StatusLamp; StatusTag stays only for what waits on the user (待批准、待回答、待复核).
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskDrawer } from '../../src/features/task';
import { TaskDrawerDemos } from '../../src/features/task/TaskDrawer.demos';
import type { RunRow } from '../../src/pages/overview/briefModel';
import { RunningSection } from '../../src/pages/overview/RunningSection';
import { StatusTagOrLamp } from '../../src/ui';

afterEach(cleanup);
const noop = () => {};

const demo = <P,>(list: Array<{ name: string; props: P }>, name: string) => list.find((d) => d.name === name)!.props;
const stub = (el: Element) => [...el.querySelectorAll('[data-stub="StatusLamp"], [data-stub="StatusTag"]')].map((e) => e.getAttribute('data-stub'));

describe(' status marks', () => {
  it('StatusTagOrLamp: what waits on the user is a StatusTag, any other state a StatusLamp, both with the given word', () => {
    for (const state of ['waiting', 'awaiting_approval', 'awaiting_input', 'waiting_user'] as const) {
      const { container } = render(<StatusTagOrLamp state={state} label="等你" />);
      expect(stub(container), state).toEqual(['StatusTag']);
      expect(container.textContent).toBe('等你');
      cleanup();
    }
    for (const state of ['running', 'stopped', 'needs_review', 'failed'] as const) {
      const { container } = render(<StatusTagOrLamp state={state} label="词" />);
      expect(stub(container), state).toEqual(['StatusLamp']);
      expect(container.textContent).toBe('词');
      cleanup();
    }
  });

  it('a task waiting on review keeps the yellow block; a stopped task gets a lamp', () => {
    const waiting = render(<TaskDrawer {...demo(TaskDrawerDemos, 'review')} />);
    expect(waiting.container.querySelector('dd [data-stub="StatusTag"]')?.textContent).toBe('待复核');
    cleanup();
    const stopped = render(<TaskDrawer {...demo(TaskDrawerDemos, 'stopped')} />);
    expect(stopped.container.querySelector('dd [data-stub="StatusLamp"]')?.textContent).toContain('已取消');
    expect(stopped.container.querySelector('dd [data-stub="StatusTag"]')).toBeNull();
  });

  it('a running row in 进行中 shows a lamp; a session waiting on approval keeps the yellow block', () => {
    const session = { id: 's1', kind: 'code', agent: 'Codex', title: '修 HostLink', cwd: '/w/app', task_id: null, since: 0, last_line: null } as const;
    const rows = [
      { k: 'code', session: { ...session, state: 'running_tool' } },
      { k: 'code', session: { ...session, id: 's2', state: 'awaiting_approval' } },
    ] as unknown as RunRow[];
    const { container } = render(<RunningSection q={{ status: 'success', data: true }} rows={rows} convs={0} code={2} activeRuns={{}} now={1000} lost={false} go={noop} onJumpSession={noop} />);
    expect(stub(container)).toEqual(['StatusLamp', 'StatusTag']);
  });
});
