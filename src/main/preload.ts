import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { AgentEvent, WadentApi } from '../shared/api.ts';

const api: WadentApi = {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (input) => ipcRenderer.invoke('settings:save', input),
  setOptions: (options) => ipcRenderer.invoke('settings:options', options),
  pickWorkspace: () => ipcRenderer.invoke('workspace:pick'),
  send: (text) => ipcRenderer.invoke('agent:send', text),
  stop: () => ipcRenderer.invoke('agent:stop'),
  reset: () => ipcRenderer.invoke('agent:reset'),
  answerApproval: (id, answer) => ipcRenderer.invoke('agent:answer', id, answer),
  rollback: () => ipcRenderer.invoke('agent:rollback'),
  listGuards: () => ipcRenderer.invoke('guard:list'),
  removeGuard: (name) => ipcRenderer.invoke('guard:remove', name),
  getRecords: () => ipcRenderer.invoke('records:get'),
  exportReport: () => ipcRenderer.invoke('report:export'),
  onEvent: (listener) => {
    const handler = (_e: IpcRendererEvent, event: AgentEvent) => listener(event);
    ipcRenderer.on('agent:event', handler);
    return () => ipcRenderer.off('agent:event', handler);
  },
};

contextBridge.exposeInMainWorld('wadent', api);
