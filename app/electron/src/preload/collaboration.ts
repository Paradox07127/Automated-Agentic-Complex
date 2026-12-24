// `window.collaboration`: the collaboration bar's page gets this and nothing else of the shell.
import { contextBridge, ipcRenderer } from 'electron';
import { PANEL_ACTION, PANEL_STATE } from '../common/capture.ts';
import type { BarBridge, BarView } from '../../../../protocol/ui-bridge/collaboration.mts';

export function installCollaboration() {
  const bridge: BarBridge = {
    onView(show) {
      ipcRenderer.on(PANEL_STATE, (_event, view: BarView) => show(view));
      ipcRenderer.send(PANEL_ACTION, 'ready', {});
    },
    act(act, fields = {}) { ipcRenderer.send(PANEL_ACTION, act, fields); },
  };
  contextBridge.exposeInMainWorld('collaboration', bridge);
}
