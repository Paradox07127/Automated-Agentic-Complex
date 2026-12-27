import { useEffect, useState, useSyncExternalStore } from 'react';
import { getBridge, type AgenticComplexBridge } from '../bridge';
import type { AgentdConnection, RuntimeSnapshot } from '../bridge/runtimeSnapshot';

/** An agentd that runs and gives no answer for this long hangs: the shell restarts only one that ended. */
const HANGS_MS = 30_000;

/** Whether the shell still brings agentd back by itself; false once it could not. `down`: agentd gives no answer now. */
export function useBackendRecovering(down: boolean): boolean {
  const rt = useRuntimeSnapshot();
  const state = rt?.processes.agentd.state;
  const mute = down && state === 'running';
  const [hangs, setHangs] = useState(false);
  useEffect(() => {
    if (!mute) return;
    const id = setTimeout(() => setHangs(true), HANGS_MS);
    return () => {
      clearTimeout(id);
      setHangs(false);
    };
  }, [mute]);
  return !rt?.config_error && state !== 'failed' && state !== 'port_in_use' && !hangs;
}

const latest = new WeakMap<AgenticComplexBridge, RuntimeSnapshot>();

/** The last character the renderer confirmed can outlive its process, for example after hiding the character. */
export const renderedCharacter = (s: RuntimeSnapshot | null) => s?.processes.avatar.state === 'running' ? s.character.shown : null;

const subscribe = (changed: () => void) => {
  const bridge = getBridge();
  return bridge.app.onRuntime((s) => {
    latest.set(bridge, s);
    changed();
  });
};

/** The shell's runtime snapshot as last pushed; null before the first push. */
export const useRuntimeSnapshot = (): RuntimeSnapshot | null => useSyncExternalStore(subscribe, () => latest.get(getBridge()) ?? null);

/** The shell's `/feed` connection to agentd; null before the first push. */
export const useAgentdConnection = (): AgentdConnection | null => useRuntimeSnapshot()?.agentd_connection ?? null;
