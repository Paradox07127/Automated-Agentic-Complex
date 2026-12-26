import { create } from 'zustand';
import type { SayRequest, SayResult } from '../../../../bridge';
import type { SayFailure } from './QuickInputBox';

/** What 重试发送 sends again; null once the box no longer says what it said. */
export interface Failure {
  res: SayFailure;
  request: SayRequest | null;
}

/** 快速输入's unsent text and the line on its way out, kept in the page while native closes and reopens the panel. */
export const useSend = create<{ draft: string; sending: { draft: string } | null; failure: Failure | null }>(() => ({ draft: '', sending: null, failure: null }));
const { getState, setState } = useSend;

/** Bumped by 结束: a line that returns after it does not go back into the ended conversation. */
let round = 0;
export const endRound = () => void round++;

export const edit = (draft: string) => setState({ draft, failure: null });

/** The panel closed: a line still going out takes its text along, so the next box is empty, and a reason already read goes. */
export const close = () => setState(({ sending, draft }) => (sending ? { draft: '', sending: null } : { draft, failure: null }));

/** The attachment or a toggle changed: the failed request is stale. */
export const forgetRequest = () => setState(({ failure }) => ({ failure: failure && { ...failure, request: null } }));

/** Sends the draft by `go`. A line that failed after its panel closed comes back with its reason unless something newer is
 *  typed. Resolves, for one that went out in this round, with agentd's answer and whether its panel is still open. */
export async function send(go: () => Promise<SayResult>, request: SayRequest | null = null): Promise<(Extract<SayResult, { ok: true }> & { open: boolean }) | null> {
  const mine = { draft: getState().draft }, began = round;
  setState({ sending: mine, failure: null });
  const res = await go();
  const open = getState().sending === mine;
  if (open) setState(res.ok ? { sending: null, draft: '' } : { sending: null, failure: { res, request } });
  else if (!res.ok && getState().draft === '') setState({ draft: mine.draft, failure: { res, request: null } });
  return res.ok && began === round ? { ...res, open } : null;
}
