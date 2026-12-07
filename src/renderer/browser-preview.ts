import { settingsSchema } from '../shared/schemas'
import type { AppEvent, DesktopApi, Settings, Snapshot } from '../shared/contracts'

let settings: Settings = { theme: 'light', activeProfileId: 'preview', profiles: [{ id: 'preview', name: 'Новый профиль', endpoint: 'wss://tunnel.example.org', verifyTls: true, useEnvironmentProxy: false, port: 0, username: 'root', certificatePath: '', tlsKeyPath: '', sshKeyPath: '' }] }
const listeners = new Set<(event: AppEvent) => void>()
const unavailable = async (): Promise<never> => { throw new Error('SSH доступен только в desktop-приложении') }
export const browserPreviewApi: DesktopApi = {
  snapshot: async (): Promise<Snapshot> => ({ settings: structuredClone(settings), credentials: { canPersist: false, byProfile: {} }, connection: { phase: 'idle', message: 'Предпросмотр интерфейса', sftp: 'idle', shell: 'idle' }, logs: [], transfers: [], prompt: null, version: 'предпросмотр', platform: 'browser', binaryAvailable: false }),
  saveSettings: async (next, passwords) => {
    if (passwords?.length) return unavailable()
    settings = settingsSchema.parse({ ...next, theme: settings.theme })
    return structuredClone(settings)
  },
  setTheme: async theme => { settings = { ...settings, theme }; for (const listener of listeners) listener({ type: 'theme', value: theme }); return theme },
  chooseFile: async () => unavailable(), connect: async () => unavailable(), disconnect: async () => unavailable(), respondPrompt: async () => unavailable(),
  terminalInput: () => {}, terminalResize: () => {}, terminalAck: () => {}, reopenShell: async () => unavailable(), listDirectory: async () => unavailable(), upload: async () => unavailable(), download: async () => unavailable(), cancelTransfer: async () => unavailable(),
  onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener) },
}
