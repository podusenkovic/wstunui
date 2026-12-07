// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { AppEvent, DesktopApi, Snapshot } from '../src/shared/contracts'
import type { ComponentType } from 'react'
vi.mock('../src/renderer/components/TerminalPane', () => ({ TerminalPane: () => <div aria-label="Test terminal mount" /> }))
let App: ComponentType
let listener: (event: AppEvent) => void
const settings = { theme: 'light' as const, activeProfileId: 'test', profiles: [{ id: 'test', name: 'Test profile', endpoint: 'wss://relay.example', port: 2022, username: 'root', certificatePath: '/test/cert', tlsKeyPath: '/test/tls', sshKeyPath: '/test/ssh' }] }
const state = (): Snapshot => ({ settings: structuredClone(settings), credentials: { canPersist: true, byProfile: {} }, connection: { phase: 'idle', message: 'Ready', sftp: 'idle', shell: 'idle' }, logs: [], transfers: [], prompt: null, version: 'test', platform: 'test', binaryAvailable: true })
const api: DesktopApi = {
  snapshot: vi.fn(), saveSettings: vi.fn(async value => value), setTheme: vi.fn(async value => value), chooseFile: vi.fn(async () => null), connect: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), respondPrompt: vi.fn(async () => {}),
  terminalInput: vi.fn(), terminalResize: vi.fn(), terminalAck: vi.fn(), reopenShell: vi.fn(async () => {}),
  listDirectory: vi.fn(), upload: vi.fn(async () => {}), download: vi.fn(async () => {}), cancelTransfer: vi.fn(async () => {}),
  onEvent: vi.fn(callback => { listener = callback; return () => {} }),
}
beforeAll(async () => { window.desktop = api; App = (await import('../src/renderer/App')).default })
beforeEach(() => {
  vi.clearAllMocks(); vi.mocked(api.snapshot).mockResolvedValue(state()); vi.mocked(api.listDirectory).mockResolvedValue({ path: '/', entries: [] })
  vi.mocked(api.saveSettings).mockImplementation(async value => value); vi.mocked(api.setTheme).mockImplementation(async value => value)
  delete document.documentElement.dataset.theme
})
afterEach(cleanup)
async function openSettings() {
  await screen.findByText('Test profile')
  fireEvent.click(screen.getByRole('button', { name: 'Открыть настройки профиля' }))
  return screen.getByRole('dialog', { name: 'Настройки подключения' })
}
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))

describe('operator interface', () => {
  it('shows actual disconnected state and no invented files or host trust controls', async () => {
    render(<App />)
    await screen.findByText('Test profile')
    expect(screen.getByRole('button', { name: 'Подключиться' })).toBeEnabled()
    fireEvent.click(screen.getByRole('tab', { name: 'Файлы' }))
    expect(screen.getByText('SFTP ожидает подключения', { selector: 'strong' })).toBeInTheDocument()
    expect(api.listDirectory).not.toHaveBeenCalled()
    await openSettings()
    expect(screen.queryByText(/Доверять ключу|Сбросить доверие|SHA256:/)).toBeNull()
  })
  it('makes legacy TLS and proxy choices explicit and persists them per profile', async () => {
    render(<App />); await openSettings()
    const tls = screen.getByRole('checkbox', { name: 'Проверять TLS-сертификат relay' })
    const proxy = screen.getByRole('checkbox', { name: 'Использовать HTTP proxy из окружения' })
    expect(tls).toBeChecked(); expect(proxy).not.toBeChecked()
    fireEvent.click(tls); fireEvent.click(proxy)
    expect(screen.getByText('Режим старого скрипта')).toBeInTheDocument(); save()
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ profiles: [expect.objectContaining({ verifyTls: false, useEnvironmentProxy: true })] }), []))
    await screen.findByText('TLS relay без проверки')
  })
  it('locks profile and password settings while connecting but not the theme', async () => {
    vi.mocked(api.snapshot).mockResolvedValue({ ...state(), connection: { phase: 'connecting', message: 'Connecting', sftp: 'idle', shell: 'idle' } })
    render(<App />); const dialog = await openSettings()
    expect(screen.getByRole('checkbox', { name: 'Проверять TLS-сертификат relay' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Использовать HTTP proxy из окружения' })).toBeDisabled()
    expect(screen.getByLabelText('Пароль SSH')).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Тёмная' })).toBeEnabled()
  })
  it('enables TLS verification for newly added profiles', async () => {
    render(<App />); await openSettings()
    fireEvent.click(screen.getByRole('button', { name: 'Добавить профиль' }))
    expect(screen.getByRole('checkbox', { name: 'Проверять TLS-сертификат relay' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Использовать HTTP proxy из окружения' })).not.toBeChecked()
  })
  it('lets the operator cancel a connection before SSH is ready', async () => {
    vi.mocked(api.snapshot).mockResolvedValue({ ...state(), connection: { phase: 'starting', message: 'Starting', sftp: 'idle', shell: 'idle' } })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'Отменить' }))
    expect(api.disconnect).toHaveBeenCalledTimes(1)
  })
  it('does not turn a directory error into an automatic infinite retry', async () => {
    vi.mocked(api.snapshot).mockResolvedValue({ ...state(), connection: { phase: 'connected', message: 'Ready', sftp: 'ready', shell: 'ready' } })
    vi.mocked(api.listDirectory).mockRejectedValue(new Error('test directory access denied'))
    render(<App />); await screen.findByText('Test profile')
    fireEvent.click(screen.getByRole('tab', { name: 'Файлы' }))
    await screen.findByText('test directory access denied')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    expect(api.listDirectory).toHaveBeenCalledTimes(1)
  })
  it('keeps the passphrase field focused while typing and never persists the phrase', async () => {
    vi.mocked(api.snapshot).mockResolvedValue({ ...state(), connection: { phase: 'passphrase', message: 'Enter phrase', sftp: 'idle', shell: 'idle' }, prompt: { id: 'phrase-test', kind: 'passphrase', keyName: 'synthetic key' } })
    render(<App />)
    const field = await screen.findByLabelText('Фраза')
    await waitFor(() => expect(field).toHaveFocus())
    fireEvent.change(field, { target: { value: 'test phrase' } })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    expect(field).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Продолжить' }))
    expect(api.respondPrompt).toHaveBeenCalledWith('phrase-test', 'test phrase', undefined)
    expect(api.saveSettings).not.toHaveBeenCalled(); expect(field).toHaveValue('')
  })
  it('offers explicit password fallback but leaves passphrase cancellation as cancellation', async () => {
    vi.mocked(api.snapshot).mockResolvedValue({ ...state(), prompt: { id: 'phrase-test', kind: 'passphrase', keyName: 'synthetic key', canUsePassword: true } })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'Использовать пароль SSH' }))
    expect(api.respondPrompt).toHaveBeenCalledWith('phrase-test', null, true)
    fireEvent.click(screen.getByRole('button', { name: 'Отменить' }))
    expect(api.respondPrompt).toHaveBeenLastCalledWith('phrase-test', null, undefined)
  })
  it('keeps connection events received during initial snapshot loading', async () => {
    let resolve!: (value: Snapshot) => void
    vi.mocked(api.snapshot).mockImplementation(() => new Promise(done => { resolve = done }))
    render(<App />)
    act(() => listener({ type: 'connection', value: { phase: 'starting', message: 'Newer event', sftp: 'idle', shell: 'idle' } }))
    await act(async () => resolve(state()))
    await screen.findByText('Newer event')
    expect(screen.getByRole('button', { name: 'Отменить' })).toBeEnabled()
  })
})

describe('theme and password editor', () => {
  it('loads the saved dark theme and switches without disconnecting or remounting the terminal', async () => {
    const initial = state(); initial.settings.theme = 'dark'; initial.connection.phase = 'connected'
    vi.mocked(api.snapshot).mockResolvedValue(initial)
    render(<App />); await screen.findByText('Test profile')
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'))
    const terminal = screen.getByLabelText('Test terminal mount')
    fireEvent.click(screen.getByRole('button', { name: 'Светлая' }))
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('light'))
    expect(api.setTheme).toHaveBeenCalledWith('light')
    expect(api.disconnect).not.toHaveBeenCalled(); expect(api.saveSettings).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Test terminal mount')).toBe(terminal)
  })
  it('keeps a changed theme when a stale profile draft is saved', async () => {
    render(<App />); const dialog = await openSettings()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Тёмная' }))
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'))
    save(); await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.documentElement.dataset.theme).toBe('dark')
  })
  it('does not expose a saved password and keeps an empty unchanged input', async () => {
    const initial = state(); initial.credentials.byProfile.test = { hasPassword: true, storage: 'saved' }
    vi.mocked(api.snapshot).mockResolvedValue(initial)
    render(<App />); await openSettings()
    expect(screen.getByLabelText('Пароль SSH')).toHaveValue('')
    expect(screen.getByRole('checkbox', { name: 'Запомнить на этом компьютере' })).toBeChecked()
    save(); await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith(expect.anything(), []))
  })
  it('sets a password with explicit storage and clears the renderer draft on reopen', async () => {
    render(<App />); await openSettings()
    const field = screen.getByLabelText('Пароль SSH')
    expect(field).toHaveAttribute('type', 'password')
    fireEvent.change(field, { target: { value: 'synthetic-renderer-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Показать пароль' }))
    expect(field).toHaveAttribute('type', 'text')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Запомнить на этом компьютере' }))
    save()
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith(expect.anything(), [{ profileId: 'test', action: 'set', password: 'synthetic-renderer-password', remember: true }]))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await openSettings(); expect(screen.getByLabelText('Пароль SSH')).toHaveValue('')
    expect(screen.getByLabelText('Пароль SSH')).toHaveAttribute('type', 'password')
  })
  it('deletes a saved password only through an explicit clear action', async () => {
    const initial = state(); initial.credentials.byProfile.test = { hasPassword: true, storage: 'saved' }
    vi.mocked(api.snapshot).mockResolvedValue(initial)
    render(<App />); await openSettings()
    fireEvent.click(screen.getByRole('button', { name: 'Удалить пароль' })); save()
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith(expect.anything(), [{ profileId: 'test', action: 'clear' }]))
  })
  it('can move a saved password to session-only without returning plaintext', async () => {
    const initial = state(); initial.credentials.byProfile.test = { hasPassword: true, storage: 'saved' }
    vi.mocked(api.snapshot).mockResolvedValue(initial)
    render(<App />); await openSettings()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Запомнить на этом компьютере' })); save()
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith(expect.anything(), [{ profileId: 'test', action: 'keep', remember: false }]))
  })
  it('disables persistence when OS secret storage is unavailable', async () => {
    const initial = state(); initial.credentials.canPersist = false
    vi.mocked(api.snapshot).mockResolvedValue(initial)
    render(<App />); await openSettings()
    expect(screen.getByRole('checkbox', { name: 'Запомнить на этом компьютере' })).toBeDisabled()
    expect(screen.getByLabelText('Пароль SSH')).toBeEnabled()
  })
  it('drops password drafts when username changes and keeps global settings when adding profiles', async () => {
    render(<App />); await openSettings()
    fireEvent.change(screen.getByLabelText('Пароль SSH'), { target: { value: 'synthetic-draft' } })
    fireEvent.change(screen.getByLabelText('Пользователь SSH'), { target: { value: 'another' } })
    expect(screen.getByLabelText('Пароль SSH')).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: 'Добавить профиль' })); save()
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ theme: 'light', profiles: expect.any(Array) }), []))
    expect(vi.mocked(api.saveSettings).mock.calls[0][0].profiles).toHaveLength(2)
  })
  it('allows password-only profiles past the client preflight', async () => {
    const initial = state(); initial.settings.profiles[0].sshKeyPath = ''; initial.credentials.byProfile.test = { hasPassword: true, storage: 'session' }
    vi.mocked(api.snapshot).mockResolvedValue(initial)
    render(<App />); await screen.findByText('Test profile')
    fireEvent.click(screen.getByRole('button', { name: 'Подключиться' }))
    await waitFor(() => expect(api.connect).toHaveBeenCalledWith('test'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
