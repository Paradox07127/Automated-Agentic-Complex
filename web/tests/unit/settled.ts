import { act } from '@testing-library/react';
import { DOUBLE_CLICK_MS } from '../../src/features/approval/ApprovalCard';

/** Until a card that just appeared takes 批准, and the next press is no longer the rest of a double one. */
export const settled = () => act(() => new Promise((r) => setTimeout(r, DOUBLE_CLICK_MS)));
