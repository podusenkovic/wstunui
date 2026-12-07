import { contextBridge, ipcRenderer } from 'electron'
import type { AppEvent, DesktopApi } from '../shared/contracts'
const api: DesktopApi = {
  snapshot: () => ipcRenderer.invoke('app:snapshot'),
  saveSettings: (settings, passwords = []) => ipcRenderer.invoke('profiles:save', { settings, passwords }),
  setTheme: theme => ipcRenderer.invoke('theme:set', theme),
  chooseFile: kind => ipcRenderer.invoke('files:choose', kind),
  connect: id => ipcRenderer.invoke('connection:start', id),
  disconnect: () => ipcRenderer.invoke('connection:stop'),
  respondPrompt: (id, response, usePassword) => ipcRenderer.invoke('prompt:respond', { id, response, usePassword }),
  terminalInput: data => ipcRenderer.send('terminal:input', data),
  terminalResize: (cols, rows) => ipcRenderer.send('terminal:resize', { cols, rows }),
  terminalAck: sequence => ipcRenderer.send('terminal:ack', sequence),
  reopenShell: () => ipcRenderer.invoke('terminal:reopen'),
  listDirectory: path => ipcRenderer.invoke('remote:list', path),
  upload: directory => ipcRenderer.invoke('remote:upload', directory),
  download: path => ipcRenderer.invoke('remote:download', path),
  cancelTransfer: id => ipcRenderer.invoke('transfer:cancel', id),
  onEvent: listener => {
    const handler = (_event: Electron.IpcRendererEvent, payload: AppEvent) => listener(payload)
    ipcRenderer.on('app:event', handler)
    return () => ipcRenderer.removeListener('app:event', handler)
  },
}
const startupTheme = process.argv.includes('--wstun-theme=dark') ? 'dark' : 'light'
window.addEventListener('DOMContentLoaded', () => { document.documentElement.dataset.theme = startupTheme }, { once: true })
contextBridge.exposeInMainWorld('desktop', api)
