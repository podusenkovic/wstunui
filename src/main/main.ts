import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, safeStorage } from 'electron'
import { join, posix, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { lstat } from 'node:fs/promises'
import { z } from 'zod'
import { Controller } from './controller'
import { listDirectory, sftpStat } from './services/transfer-service'
import { idSchema, promptResponseSchema, remotePathSchema, saveSettingsSchema, themeSchema, terminalSizeSchema } from '../shared/schemas'
import type { AppEvent } from '../shared/contracts'

app.setName('Wstun UI')
let window: BrowserWindow | null = null
let controller: Controller
let quitAllowed = false
const rendererFile = join(__dirname, '../renderer/index.html')
const devUrl = process.env.ELECTRON_RENDERER_URL
function allowed(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return false
  const url = event.senderFrame?.url
  if (!url) return false
  if (devUrl) { try { return new URL(url).origin === new URL(devUrl).origin } catch { return false } }
  return url === pathToFileURL(rendererFile).href
}
function handle(channel: string, action: (value: unknown) => unknown): void {
  ipcMain.handle(channel, async (event, value) => {
    if (!allowed(event)) throw new Error('Запрос из недоверенного окна отклонён')
    try { return await action(value) }
    catch (error) {
      if (error instanceof z.ZodError) throw new Error(error.issues[0]?.message ?? 'Неверные параметры')
      throw new Error(error instanceof Error ? error.message : 'Операция не выполнена')
    }
  })
}
function requireWindow(): BrowserWindow { if (!window || window.isDestroyed()) throw new Error('Окно закрыто'); return window }
function requireConnected(): void { if (controller.snapshot().connection.phase !== 'connected') throw new Error('Сначала подключитесь к устройству') }
async function confirmReplace(name: string, target: string): Promise<boolean> {
  const answer = await dialog.showMessageBox(requireWindow(), { type: 'warning', title: 'Заменить файл?', message: `Файл «${name}» уже существует`, detail: `${target}\nСуществующий файл будет заменён только после завершения передачи.`, buttons: ['Отмена', 'Заменить'], defaultId: 0, cancelId: 0, noLink: true })
  return answer.response === 1
}
function registerIpc(): void {
  handle('app:snapshot', () => controller.snapshot())
  handle('profiles:save', value => { const input = saveSettingsSchema.parse(value); return controller.saveSettings(input.settings, input.passwords) })
  handle('theme:set', async value => {
    const theme = await controller.setTheme(themeSchema.parse(value))
    nativeTheme.themeSource = theme
    window?.setBackgroundColor(theme === 'dark' ? '#0F1A2B' : '#F4F6FA')
    return theme
  })
  handle('files:choose', async value => {
    const kind = z.enum(['certificate', 'tlsKey', 'sshKey']).parse(value)
    const result = await dialog.showOpenDialog(requireWindow(), {
      title: { certificate: 'Выберите TLS-сертификат', tlsKey: 'Выберите TLS private key', sshKey: 'Выберите SSH private key' }[kind],
      properties: ['openFile', 'showHiddenFiles'],
      ...(kind === 'certificate' ? { filters: [{ name: 'PEM-сертификаты', extensions: ['crt', 'pem', 'cer'] }, { name: 'Все файлы', extensions: ['*'] }] } : {}),
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  handle('connection:start', value => controller.connect(idSchema.parse(value)))
  handle('connection:stop', () => controller.disconnect())
  handle('prompt:respond', value => { const result = promptResponseSchema.parse(value); controller.respondPrompt(result.id, result.response, result.usePassword) })
  handle('terminal:reopen', () => controller.reopenShell())
  ipcMain.on('terminal:input', (event, value) => { if (allowed(event) && typeof value === 'string' && value.length <= 65536) controller.ssh.input(value) })
  ipcMain.on('terminal:resize', (event, value) => { const parsed = terminalSizeSchema.safeParse(value); if (allowed(event) && parsed.success) controller.ssh.resize(parsed.data.cols, parsed.data.rows) })
  ipcMain.on('terminal:ack', (event, value) => { if (allowed(event) && Number.isSafeInteger(value) && value >= 0) controller.ssh.ack(value) })
  handle('remote:list', async value => { requireConnected(); return listDirectory(await controller.ssh.getSftp(), remotePathSchema.parse(value)) })
  handle('remote:upload', async value => {
    const directory = remotePathSchema.parse(value); requireConnected()
    const picker = await dialog.showOpenDialog(requireWindow(), { title: 'Загрузить файл на устройство', properties: ['openFile', 'showHiddenFiles'] })
    if (picker.canceled || !picker.filePaths[0]) return
    requireConnected()
    const local = picker.filePaths[0]
    const sftp = await controller.ssh.getSftp()
    const path = posix.join(directory, basename(local))
    remotePathSchema.parse(path)
    let overwrite = false
    try {
      const info = await sftpStat(sftp, path, false)
      if (!info.isFile()) throw new Error('По этому пути уже находится каталог или специальный файл')
      if (!await confirmReplace(basename(local), path)) return
      overwrite = true
    } catch (e) { if ((e as { code?: number }).code !== 2) throw e }
    requireConnected()
    await controller.transfers.upload(sftp, local, directory, overwrite)
  })
  handle('remote:download', async value => {
    const path = remotePathSchema.parse(value); requireConnected()
    const picker = await dialog.showSaveDialog(requireWindow(), { title: 'Скачать файл с устройства', defaultPath: posix.basename(path), properties: ['showOverwriteConfirmation', 'createDirectory'] })
    if (picker.canceled || !picker.filePath) return
    let overwrite = false
    try {
      const info = await lstat(picker.filePath)
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Нельзя заменить каталог или символическую ссылку')
      if (!await confirmReplace(basename(picker.filePath), picker.filePath)) return
      overwrite = true
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    requireConnected()
    await controller.transfers.download(await controller.ssh.getSftp(), path, picker.filePath, overwrite)
  })
  handle('transfer:cancel', value => controller.transfers.cancel(idSchema.parse(value)))
}
function emit(event: AppEvent): void { if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('app:event', event) }
function createWindow(): void {
  window = new BrowserWindow({
    width: 1220, height: 820, minWidth: 700, minHeight: 580, backgroundColor: nativeTheme.themeSource === 'dark' ? '#0F1A2B' : '#F4F6FA', title: 'Wstun UI', show: false,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), additionalArguments: [`--wstun-theme=${controller.profiles.get().theme ?? 'light'}`], contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.webContents.on('will-attach-webview', event => event.preventDefault())
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  window.webContents.session.setPermissionCheckHandler(() => false)
  window.webContents.on('render-process-gone', () => { void controller.disconnect() })
  window.on('close', () => { void controller.disconnect() })
  window.on('closed', () => { window = null })
  window.once('ready-to-show', () => window?.show())
  if (devUrl) void window.loadURL(devUrl)
  else void window.loadFile(rendererFile)
}
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { if (window?.isMinimized()) window.restore(); window?.focus() })
  void app.whenReady().then(async () => {
    const os = ({ darwin: 'mac', win32: 'win', linux: 'linux' } as Record<string, string>)[process.platform]
    controller = new Controller({
      configPath: join(app.getPath('userData'), 'settings.json'), credentialsPath: join(app.getPath('userData'), 'credentials.json'),
      crypto: {
        available: async () => {
          const available = await safeStorage.isAsyncEncryptionAvailable()
          return available && (process.platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))
        },
        encrypt: value => safeStorage.encryptStringAsync(value),
        decrypt: async value => (await safeStorage.decryptStringAsync(value)).result,
      },
      home: homedir(), resources: app.isPackaged ? join(process.resourcesPath, 'wstunnel') : join(app.getAppPath(), 'resources/bin', `${os}-${process.arch}`),
      version: app.getVersion(), emit,
    })
    await controller.init()
    nativeTheme.themeSource = controller.profiles.get().theme ?? 'light'
    registerIpc()
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ label: 'Wstun UI', submenu: [{ role: 'about' as const }, { type: 'separator' as const }, { role: 'hide' as const }, { role: 'hideOthers' as const }, { type: 'separator' as const }, { role: 'quit' as const }] }] : []),
      { label: 'Правка', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
      { label: 'Окно', submenu: [{ role: 'minimize' }, { role: 'close' }, { role: 'togglefullscreen' }] },
    ]))
    createWindow()
    app.on('activate', () => { if (!window) createWindow() })
  }).catch(error => { dialog.showErrorBox('Wstun UI', error instanceof Error ? error.message : 'Не удалось запустить приложение'); app.quit() })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  app.on('before-quit', event => {
    if (quitAllowed || !controller) return
    event.preventDefault()
    void controller.disconnect().finally(() => { quitAllowed = true; app.quit() })
  })
}
