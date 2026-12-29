// `window.collaboration`: the collaboration bar's page gets this and nothing else of the shell.
import { contextBridge, ipcRenderer } from 'electron';
import { PANEL_ACTION, PANEL_STATE } from '../common/capture.ts';
import type { BarBridge, BarView } from '../../../../protocol/ui-bridge/collaboration.mts';

export function installCollaboration() {
  const bridge: BarBridge = {
    onView(show) {
      const told = (_event: unknown, view: BarView) => show(view);
      ipcRenderer.on(PANEL_STATE, told);
      ipcRenderer.send(PANEL_ACTION, 'ready', {});
      return () => void ipcRenderer.off(PANEL_STATE, told);
    },
    act(act, fields = {}) { ipcRenderer.send(PANEL_ACTION, act, fields); },
  };
  contextBridge.exposeInMainWorld('collaboration', bridge);
}
