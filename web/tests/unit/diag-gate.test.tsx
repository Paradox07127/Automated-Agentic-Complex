import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { WIRE_DIAG_GATE } from '../../src/mock/fixtures/wire/system';
import { GatePanel } from '../../src/pages/diag/GatePanel';

afterEach(cleanup);

it('names 专注模式 and typing when they hold her back', () => {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <GatePanel waiting={[]} gate={{ ...WIRE_DIAG_GATE, focus: true, typing: true }} />
    </QueryClientProvider>,
  );
  expect(screen.getByText('专注模式中，仅播报重要提醒')).toBeTruthy();
  expect(screen.getByText('用户正在输入，仅播报重要提醒')).toBeTruthy();
});
