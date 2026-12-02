import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { DEFAULT_PINS, type BriefDay } from '../../src/pages/overview/briefDay';
import { OverviewTab } from '../../src/pages/overview/OverviewTab';

afterEach(() => {
  delete window.agenticComplex;
});

describe('native focus and reminder landing', () => {
  it('the brief’s 提醒 panel is the landing target for /overview?focus=reminders', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const day = (await bridge.agentd.request<BriefDay>('GET', '/brief/day?date=2026-11-20')).body!;
    const { container } = render(
      <QueryClientProvider client={createQueryClient()}>
        <OverviewTab day={day} pins={DEFAULT_PINS} onPins={() => {}} go={() => {}} links={{}} isToday line={undefined} pending={null} running={null} done={undefined} convs={undefined} reminders={[]} onTask={() => {}} goPage={() => {}} />
      </QueryClientProvider>,
    );
    expect(container.querySelector('[data-nav-target="reminders"]')?.getAttribute('aria-label')).toBe('提醒');
  });
});
