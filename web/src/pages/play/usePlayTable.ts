import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AgentdCallError } from '../../bridge/agentd';
import { failureText } from '../../domain/errorText';
import i18next from '../../i18n';
import { useToast } from '../../shell/toast';
import { actOn, leaveGame, readTable, startGame, type WireTable } from './api';
import { useTableChanges } from './live';
import { ACTION_OF, type Key } from './model';

const KEY = ['play', 'blackjack'];

/** The toast for a step agentd refused or the bridge did not complete. */
export function stepFailure(e: unknown): string {
  const code = e instanceof AgentdCallError ? e.code : null;
  if (code === 'no_game') return i18next.t('play:error.noGame');
  if (code === 'illegal_action') return i18next.t('play:error.illegal');
  const reason = e instanceof AgentdCallError ? failureText(e).text : String(e);
  return i18next.t('play:error.other', { reason });
}

/** The table read once per visit and again at each step agentd announces on /feed (no polling); each step's reply replaces
 *  it, a failed step says why and reads it again. */
export function usePlayTable() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: KEY, queryFn: readTable, staleTime: Number.POSITIVE_INFINITY, refetchOnMount: 'always', refetchOnWindowFocus: false });
  const [busy, setBusy] = useState<Key | 'leave' | null>(null);
  useTableChanges(() => void qc.invalidateQueries({ queryKey: KEY }));

  const run = async (key: Key | 'leave', call: () => Promise<WireTable>) => {
    if (busy) return;
    setBusy(key);
    try {
      qc.setQueryData(KEY, await call());
    } catch (e) {
      toast(stepFailure(e), { severity: 'warning' });
      void q.refetch();
    } finally {
      setBusy(null);
    }
  };

  const press = (key: Key) => {
    const action = ACTION_OF[key];
    void run(key, action ? () => actOn(action) : startGame);
  };
  return { q, busy, press, leave: () => void run('leave', leaveGame) };
}
