import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge, type CharacterEntry } from '../../bridge';
import type { RuntimeProcess, RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import type { MmdSyncState } from '../../../../protocol/ui-bridge/motion.mts';

interface HostCharacter {
  /** The character the shell and agentd agree on; null until known. */
  current: string | null;
  /** The character the renderer has said hello with; null while it connects. */
  shown: string | null;
  known: boolean;
  switching: boolean;
  /** The avatar process as the runtime last reported it; null until known. */
  avatar: RuntimeProcess | null;
}

export const RUNTIME_DOWN: ReadonlySet<string> = new Set(['stopped', 'backoff', 'port_in_use', 'failed']);

const UNKNOWN: HostCharacter = { current: null, shown: null, known: false, switching: false, avatar: null };

export function useHostCharacter(): HostCharacter & { confirm: (id: string) => void } {
  const snapshot = useRuntimeSnapshot();
  // A confirmed switch holds until a snapshot newer than the one it was made over.
  const [confirmed, setConfirmed] = useState<{ id: string; over: RuntimeSnapshot | null } | null>(null);
  const host: HostCharacter = snapshot ? { current: snapshot.character.current, shown: snapshot.character.shown, known: true, switching: snapshot.character.switching, avatar: snapshot.processes.avatar } : UNKNOWN;
  const confirm = (id: string) => setConfirmed({ id, over: snapshot });
  return { ...host, ...(confirmed && confirmed.over === snapshot ? { current: confirmed.id, known: true } : {}), confirm };
}

export const currentOf = (roster: CharacterEntry[] | undefined, host: string | null) => roster?.find((c) => c.id === host) ?? roster?.find((c) => c.active) ?? roster?.[0];

const SYNC_IDLE: MmdSyncState = { running: false, character: null, total: 0, done: 0, failed: 0, stage: null, fraction: 0 };

export function useMmdSync(on = true): MmdSyncState {
  const qc = useQueryClient();
  const [sync, setSync] = useState<MmdSyncState>(SYNC_IDLE);
  useEffect(() => {
    if (!on) return;
    let running = false;
    let pushed = false;
    let live = true;
    const apply = (s: MmdSyncState) => {
      if (running && !s.running) {
        void qc.invalidateQueries({ queryKey: ['character', 'motions'] });
        void qc.invalidateQueries({ queryKey: ['mmd', 'list'] });
      }
      running = s.running;
      setSync(s);
    };
    getBridge()
      .mmd.syncState()
      .then((s) => live && !pushed && apply(s), () => {});
    const off = getBridge().mmd.onSync((s) => {
      pushed = true;
      apply(s);
    });
    return () => {
      live = false;
      off();
    };
  }, [on, qc]);
  return sync;
}
