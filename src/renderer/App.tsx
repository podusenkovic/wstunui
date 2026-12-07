import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, CircleAlert, Copy, Download, Eye, EyeOff, File, FileKey2, Folder, FolderOpen, FolderUp, HardDriveUpload, Info, LoaderCircle, LogOut, Moon, MoreHorizontal, Plus, Power, RefreshCw, Search, Settings2, SquareTerminal, Sun, TerminalSquare, Trash2, Upload, X } from 'lucide-react'
import type { AppEvent, ConnectionState, CredentialsSnapshot, DirectoryListing, LogEntry, PasswordUpdate, Profile, Prompt, Settings, Snapshot, Theme, Transfer } from '../shared/contracts'
import { browserPreviewApi } from './browser-preview'
import { Modal } from './components/Modal'
import { TerminalPane } from './components/TerminalPane'

const api = window.desktop ?? browserPreviewApi
const isPreview = !window.desktop
const navItems = [
  { id: 'terminal', label: 'Терминал', icon: SquareTerminal },
  { id: 'files', label: 'Файлы', icon: FolderOpen },
  { id: 'logs', label: 'Журнал', icon: TerminalSquare },
] as const
type Tab = typeof navItems[number]['id']

const emptySnapshot: Snapshot = {
  settings: { profiles: [], activeProfileId: '', theme: 'light' }, credentials: { canPersist: false, byProfile: {} },
  connection: { phase: 'idle', message: '', sftp: 'idle', shell: 'idle' }, logs: [], transfers: [], prompt: null,
  version: '', platform: '', binaryAvailable: false,
}

function messageOf(error: unknown, fallback = 'Операция не выполнена') {
  return error instanceof Error && error.message ? error.message : fallback
}
function cleanProfile(profile: Profile): Profile { return { ...profile, port: Number.isInteger(profile.port) ? profile.port : 0 } }
function newProfile(index: number): Profile {
  return { id: `profile_${Date.now().toString(36)}`, name: `Профиль ${index}`, endpoint: 'wss://c.dijitallab.ru', verifyTls: true, useEnvironmentProxy: false, port: 0, username: 'root', certificatePath: '', tlsKeyPath: '', sshKeyPath: '' }
}
function endpointHost(endpoint: string) {
  try { return new URL(endpoint).host } catch { return endpoint || 'адрес не задан' }
}
function dateFormat(value: number) { return value ? new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' }).format(value) : '—' }
function sizeFormat(size: number) { if (!size) return '—'; const units = ['Б', 'КБ', 'МБ', 'ГБ']; let value = size; let index = 0; while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1 } return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}` }
function phaseLabel(state: ConnectionState) {
  if (state.phase === 'connected') return state.sftp === 'ready' ? 'Подключено' : state.sftp === 'unavailable' ? 'Подключено без SFTP' : 'SSH подключён'
  if (state.phase === 'connecting' || state.phase === 'starting') return 'Подключение'
  if (state.phase === 'passphrase') return 'Нужна фраза'
  if (state.phase === 'stopping') return 'Отключение'
  if (state.phase === 'error') return 'Ошибка подключения'
  return 'Не подключено'
}

export default function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>(emptySnapshot)
  const [tab, setTab] = useState<Tab>('terminal')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [themeSaving, setThemeSaving] = useState(false)
  const theme = snapshot.settings.theme ?? 'light'
  const [notice, setNotice] = useState<string | null>(null)
  const [portDraft, setPortDraft] = useState('')
  const [directory, setDirectory] = useState<DirectoryListing | null>(null)
  const [directoryError, setDirectoryError] = useState<string | null>(null)
  const [directoryLoading, setDirectoryLoading] = useState(false)
  const [pathDraft, setPathDraft] = useState('/')
  const [hidden, setHidden] = useState(false)
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [logFilter, setLogFilter] = useState<'all' | LogEntry['level']>('all')
  const previousProfile = useRef<string>('')
  const refreshedUploads = useRef(new Set<string>())
  const directoryGeneration = useRef(0)

  const activeProfile = useMemo(() => snapshot.settings.profiles.find(profile => profile.id === snapshot.settings.activeProfileId), [snapshot.settings])
  const connectionBusy = snapshot.connection.phase === 'starting' || snapshot.connection.phase === 'connecting' || snapshot.connection.phase === 'passphrase' || snapshot.connection.phase === 'stopping'
  const connected = snapshot.connection.phase === 'connected'
  const sftpReady = connected && snapshot.connection.sftp === 'ready'

  const showError = useCallback((error: unknown, fallback?: string) => setNotice(messageOf(error, fallback)), [])

  useEffect(() => {
    let live = true
    let hydrated = false
    const pending: AppEvent[] = []
    const applyEvent = (current: Snapshot, event: AppEvent): Snapshot => {
      if (event.type === 'connection') return { ...current, connection: event.value }
      if (event.type === 'log') return { ...current, logs: [...current.logs, event.value].slice(-500) }
      if (event.type === 'transfer') return { ...current, transfers: [...current.transfers.filter(item => item.id !== event.value.id), event.value] }
      if (event.type === 'prompt') return { ...current, prompt: event.value }
      if (event.type === 'credentials') return { ...current, credentials: event.value }
      if (event.type === 'theme') return { ...current, settings: { ...current.settings, theme: event.value } }
      return current
    }
    const stop = api.onEvent((event: AppEvent) => {
      // Terminal chunks belong to TerminalPane, which acknowledges them after xterm writes.
      if (!live || event.type === 'terminal') return
      if (event.type === 'connection' && event.value.phase !== 'connected') directoryGeneration.current += 1
      if (!hydrated) { pending.push(event); return }
      setSnapshot(current => applyEvent(current, event))
    })
    void (async () => {
      try {
        const initial = await api.snapshot()
        if (!live) return
        hydrated = true
        setSnapshot(pending.reduce(applyEvent, initial))
      } catch (error) {
        if (live) showError(error, 'Не удалось получить состояние приложения')
      }
    })()
    return () => { live = false; stop() }
  }, [showError])

  useEffect(() => { setPortDraft(activeProfile?.port ? String(activeProfile.port) : '') }, [activeProfile?.id, activeProfile?.port])
  useEffect(() => {
    const profileChanged = previousProfile.current && previousProfile.current !== activeProfile?.id
    if (!connected || profileChanged) {
      directoryGeneration.current += 1
      setDirectory(null); setDirectoryError(null); setDirectoryLoading(false); setSelectedFile(null); setPathDraft('/')
    }
    previousProfile.current = activeProfile?.id ?? ''
  }, [activeProfile?.id, connected])

  useEffect(() => { if (snapshot.credentials.notice) setNotice(snapshot.credentials.notice) }, [snapshot.credentials.notice])
  useEffect(() => { if (snapshot.settings.profiles.length) document.documentElement.dataset.theme = theme }, [theme, snapshot.settings.profiles.length])
  const changeTheme = async (value: Theme) => {
    if (themeSaving) return
    setThemeSaving(true)
    try { const saved = await api.setTheme(value); setSnapshot(current => ({ ...current, settings: { ...current.settings, theme: saved } })) }
    catch (error) { showError(error, 'Не удалось изменить тему') }
    finally { setThemeSaving(false) }
  }
  const saveSettings = useCallback(async (settings: Settings, passwords?: PasswordUpdate[]) => {
    try { const saved = await api.saveSettings(settings, passwords); setSnapshot(current => ({ ...current, settings: { ...saved, theme: current.settings.theme ?? saved.theme } })); return saved }
    catch (error) { showError(error, 'Не удалось сохранить настройки'); throw error }
  }, [showError])

  const connect = async () => {
    if (!activeProfile) { setSettingsOpen(true); return }
    const port = Number(portDraft)
    const missing = !activeProfile.endpoint || !activeProfile.certificatePath || !activeProfile.tlsKeyPath || (!activeProfile.sshKeyPath && !snapshot.credentials.byProfile[activeProfile.id]?.hasPassword)
    if (missing || !Number.isInteger(port) || port < 1 || port > 65535) {
      setNotice(missing ? 'Укажите TLS-сертификат и ключ, а также SSH-ключ или пароль в настройках профиля' : 'Укажите порт от 1 до 65535')
      setSettingsOpen(true)
      return
    }
    try {
      const changed = { ...activeProfile, port }
      await saveSettings({ ...snapshot.settings, profiles: snapshot.settings.profiles.map(profile => profile.id === changed.id ? changed : profile) })
      await api.connect(changed.id)
    } catch (error) { showError(error, 'Подключение не началось') }
  }
  const disconnect = async () => { try { await api.disconnect() } catch (error) { showError(error, 'Не удалось отключиться') } }
  const refreshDirectory = useCallback(async (path = pathDraft) => {
    if (!sftpReady) return
    const generation = ++directoryGeneration.current
    setDirectoryLoading(true); setDirectoryError(null)
    try {
      const listing = await api.listDirectory(path)
      if (generation !== directoryGeneration.current || !sftpReady) return
      setDirectory(listing); setPathDraft(listing.path)
    }
    catch (error) {
      if (generation !== directoryGeneration.current) return
      setDirectory(null); setDirectoryError(messageOf(error, 'Не удалось открыть папку'))
    }
    finally { if (generation === directoryGeneration.current) setDirectoryLoading(false) }
  }, [pathDraft, sftpReady])
  useEffect(() => { if (tab === 'files' && sftpReady && !directory && !directoryError && !directoryLoading) void refreshDirectory('/') }, [directory, directoryError, directoryLoading, refreshDirectory, sftpReady, tab])
  useEffect(() => {
    const completed = snapshot.transfers.find(item => item.status === 'done' && item.direction === 'upload' && !refreshedUploads.current.has(item.id))
    if (!completed || !sftpReady || tab !== 'files') return
    refreshedUploads.current.add(completed.id)
    void refreshDirectory()
  }, [refreshDirectory, sftpReady, snapshot.transfers, tab])

  const openDirectory = (path: string) => { setSelectedFile(null); void refreshDirectory(path) }
  const upload = async () => { try { await api.upload(directory?.path ?? pathDraft) } catch (error) { showError(error, 'Загрузка не началась') } }
  const download = async (path: string) => { try { await api.download(path) } catch (error) { showError(error, 'Скачивание не началось') } }
  const reopenShell = async () => { try { await api.reopenShell() } catch (error) { showError(error, 'Не удалось открыть оболочку') } }
  const respondPrompt = async (id: string, response: string | null, usePassword?: boolean) => { try { await api.respondPrompt(id, response, usePassword) } catch (error) { showError(error, 'Не удалось передать ответ') } }

  const visibleEntries = (directory?.entries ?? []).filter(entry => hidden || !entry.name.startsWith('.')).sort((left, right) => (left.kind === 'directory' ? -1 : 0) - (right.kind === 'directory' ? -1 : 0) || left.name.localeCompare(right.name, 'ru'))
  const filteredLogs = snapshot.logs.filter(log => logFilter === 'all' || log.level === logFilter)

  return <div className="app-shell">
    {isPreview && <div className="preview-banner"><Info size={15} /> Предпросмотр интерфейса · SSH доступен в desktop-приложении</div>}
    <aside className="connection-rail">
      <div className="brand"><span className="brand-mark">W</span><span>Wstun <b>UI</b></span></div>
      <section className="profile-block" aria-label="Текущее подключение">
        <div className="rail-label">Подключение</div>
        <button type="button" className="profile-select" onClick={() => setSettingsOpen(true)} aria-label="Открыть настройки профиля">
          <span className="profile-dot" aria-hidden="true" /><span><strong>{activeProfile?.name ?? 'Профиль не выбран'}</strong><small>{activeProfile?.endpoint || 'Настройте подключение'}</small></span><ChevronRight size={16} />
        </button>
        {activeProfile?.verifyTls === false && <div className="rail-tls-warning" role="note"><CircleAlert size={14} /><span>TLS relay без проверки</span></div>}
        <label className="port-field"><span>Локальный порт</span><input inputMode="numeric" aria-label="Локальный порт" value={portDraft} placeholder="порт" onChange={event => setPortDraft(event.target.value.replace(/[^0-9]/g, ''))} disabled={connected || connectionBusy} /></label>
        <button className={connected || connectionBusy ? 'disconnect-button' : 'connect-button'} type="button" onClick={() => void (connected || (connectionBusy && snapshot.connection.phase !== 'stopping') ? disconnect() : connect())} disabled={snapshot.connection.phase === 'stopping'}>
          {snapshot.connection.phase === 'starting' || snapshot.connection.phase === 'connecting' ? <LoaderCircle className="spin" size={18} /> : connected || connectionBusy ? <LogOut size={18} /> : <Power size={18} />}
          {snapshot.connection.phase === 'stopping' ? 'Отключение' : connected ? 'Отключиться' : connectionBusy ? 'Отменить' : 'Подключиться'}
        </button>
        <div className={`connection-summary ${snapshot.connection.phase}`}><span /><div><strong>{phaseLabel(snapshot.connection)}</strong><small>{snapshot.connection.message || (connected ? activeProfile?.endpoint : 'Настройте профиль для начала работы')}</small></div></div>
      </section>
      <nav className="rail-nav" aria-label="Рабочие разделы">{navItems.map(item => { const Icon = item.icon; return <button key={item.id} type="button" className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)}><Icon size={19} /><span>{item.label}</span>{item.id === 'files' && snapshot.connection.sftp === 'unavailable' && <CircleAlert size={15} aria-label="SFTP недоступен" />}</button> })}</nav>
      <div className="rail-bottom"><ThemeSwitch theme={theme} disabled={themeSaving} onChange={value => void changeTheme(value)} /><button type="button" onClick={() => setSettingsOpen(true)}><Settings2 size={18} />Настройки</button><span>v{snapshot.version || '—'}</span></div>
    </aside>

    <main className="workspace">
      <header className="workspace-header"><div><h1>{navItems.find(item => item.id === tab)?.label}</h1><p>{tab === 'terminal' ? 'Интерактивная SSH-оболочка' : tab === 'files' ? 'Удалённые файлы через SFTP' : 'События соединения и сессии'}</p></div><div className="header-identity"><span className="presence-dot" /> <span>{activeProfile?.username ?? 'root'}{activeProfile?.endpoint ? ` · ${endpointHost(activeProfile.endpoint)}` : ''}</span></div></header>
      <div className="tab-strip" role="tablist" aria-label="Разделы" onKeyDown={event => { const index = navItems.findIndex(item => item.id === tab); if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return; event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? navItems.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + navItems.length) % navItems.length; setTab(navItems[next].id); document.getElementById(`tab-${navItems[next].id}`)?.focus() }}>{navItems.map(item => <button key={item.id} id={`tab-${item.id}`} role="tab" tabIndex={tab === item.id ? 0 : -1} aria-selected={tab === item.id} aria-controls={`panel-${item.id}`} className={tab === item.id ? 'selected' : ''} onClick={() => setTab(item.id)}>{item.label}</button>)}</div>

      <div className="workspace-content">
        <section id="panel-terminal" role="tabpanel" aria-labelledby="tab-terminal" className={`panel terminal-panel ${tab === 'terminal' ? '' : 'hidden-panel'}`}>
          <div className="toolbar"><div><span className="terminal-led" />{snapshot.connection.shell === 'ready' ? 'shell / интерактивный режим' : 'shell / ожидание подключения'}</div><div>{connected && snapshot.connection.shell === 'closed' && <button className="toolbar-button" type="button" onClick={() => void reopenShell()}><RefreshCw size={15} />Открыть оболочку</button>}</div></div>
          <TerminalPane api={api} visible={tab === 'terminal'} connected={connected} shellReady={snapshot.connection.shell === 'ready'} sessionKey={`${snapshot.connection.profileId ?? ''}:${snapshot.connection.connectedAt ?? 0}:${connected ? 'connected' : 'disconnected'}`} onReopen={() => void reopenShell()} />
          {!connected && <DisconnectedState onSettings={() => setSettingsOpen(true)} />}
        </section>

        <section id="panel-files" role="tabpanel" aria-labelledby="tab-files" className={`panel files-panel ${tab === 'files' ? '' : 'hidden-panel'}`}>
          <div className="file-toolbar"><button className="icon-button" type="button" onClick={() => openDirectory(directory?.path && directory.path !== '/' ? directory.path.split('/').slice(0, -1).join('/') || '/' : '/')} disabled={!sftpReady} aria-label="На уровень выше" title="На уровень выше"><FolderUp size={19} /></button><form className="path-control" onSubmit={event => { event.preventDefault(); void refreshDirectory(pathDraft) }}><span>/</span><input aria-label="Путь на сервере" value={pathDraft} onChange={event => setPathDraft(event.target.value)} disabled={!sftpReady} /><button type="submit" className="icon-button" disabled={!sftpReady} aria-label="Открыть путь" title="Открыть путь"><ChevronRight size={18} /></button></form><button className="icon-button" type="button" disabled={!sftpReady || directoryLoading} onClick={() => void refreshDirectory()} aria-label="Обновить список" title="Обновить список"><RefreshCw size={18} className={directoryLoading ? 'spin' : ''} /></button><span className="toolbar-spacer" /><label className="hidden-toggle"><input type="checkbox" checked={hidden} onChange={event => setHidden(event.target.checked)} disabled={!sftpReady} />Скрытые</label><button className="secondary-button" type="button" disabled={!sftpReady} onClick={() => void upload()}><Upload size={17} />Загрузить</button></div>
          {!sftpReady ? <FileUnavailable state={snapshot.connection} /> : directoryError ? <div className="content-error"><CircleAlert size={25} /><strong>Папка не открылась</strong><p>{directoryError}</p><button className="secondary-button" type="button" onClick={() => void refreshDirectory()}>Повторить</button></div> : directoryLoading && !directory ? <div className="file-loading"><LoaderCircle className="spin" size={24} />Загружаем список файлов</div> : <div className="file-table-wrap"><table className="file-table"><thead><tr><th>Имя</th><th>Изменён</th><th>Размер</th><th><span className="visually-hidden">Действия</span></th></tr></thead><tbody>{visibleEntries.map(entry => <tr key={entry.path} className={selectedFile === entry.path ? 'selected-row' : ''} onClick={() => setSelectedFile(entry.path)}><td><span className={`file-icon ${entry.kind}`} >{entry.kind === 'directory' ? <Folder size={18} /> : entry.kind === 'symlink' ? <MoreHorizontal size={18} /> : <File size={18} />}</span>{entry.kind === 'directory' ? <button type="button" className="file-name-button" onClick={() => openDirectory(entry.path)}>{entry.name}</button> : <span>{entry.name}</span>}</td><td>{dateFormat(entry.modified)}</td><td>{entry.kind === 'file' ? sizeFormat(entry.size) : '—'}</td><td>{entry.kind === 'file' && <button className="table-action" type="button" onClick={event => { event.stopPropagation(); void download(entry.path) }} aria-label={`Скачать ${entry.name}`} title="Скачать"><Download size={17} /></button>}</td></tr>)}</tbody></table>{directory && visibleEntries.length === 0 && <div className="empty-list">В этой папке нет файлов{hidden ? '' : ' для показа'}</div>}</div>}
          <TransferList transfers={snapshot.transfers} onCancel={id => { void api.cancelTransfer(id).catch(error => showError(error, 'Не удалось отменить передачу')) }} />
        </section>

        <section id="panel-logs" role="tabpanel" aria-labelledby="tab-logs" className={`panel log-panel ${tab === 'logs' ? '' : 'hidden-panel'}`}>
          <div className="log-toolbar"><div className="filter-group" aria-label="Фильтр журнала">{(['all', 'info', 'warn', 'error'] as const).map(level => <button key={level} type="button" className={logFilter === level ? 'current' : ''} onClick={() => setLogFilter(level)}>{level === 'all' ? 'Все' : level === 'info' ? 'Инфо' : level === 'warn' ? 'Предупреждения' : 'Ошибки'}</button>)}</div><button className="toolbar-button" type="button" disabled={!filteredLogs.length} onClick={() => { void navigator.clipboard?.writeText(filteredLogs.map(log => `${new Date(log.time).toISOString()} [${log.level}] ${log.text}`).join('\n')).then(() => setNotice('Журнал скопирован')).catch(error => showError(error, 'Не удалось скопировать журнал')) }}><Copy size={16} />Копировать</button></div>
          {filteredLogs.length ? <ol className="log-list">{filteredLogs.map(log => <li key={log.id} className={log.level}><time>{new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(log.time)}</time><span>{log.source}</span><p>{log.text}</p></li>)}</ol> : <div className="log-empty"><TerminalSquare size={31} /><strong>Журнал пока пуст</strong><p>Здесь появятся сообщения о подключении, SFTP и SSH-сессии.</p></div>}
        </section>
      </div>
      <footer className="status-bar"><span><i className={connected ? 'online' : ''} />{phaseLabel(snapshot.connection)}</span><span>{snapshot.connection.sftp === 'ready' ? 'SFTP готов' : snapshot.connection.sftp === 'unavailable' ? 'SFTP недоступен' : 'SFTP ожидает подключения'}</span><span>{snapshot.platform || 'desktop'}</span></footer>
    </main>
    {notice && <div className="notice" role="status"><CircleAlert size={18} /><span>{notice}</span><button type="button" onClick={() => setNotice(null)} aria-label="Скрыть сообщение"><X size={16} /></button></div>}
    {settingsOpen && <SettingsModal initial={snapshot.settings} credentials={snapshot.credentials} locked={connected || connectionBusy} theme={theme} themeSaving={themeSaving} onThemeChange={value => void changeTheme(value)} onClose={() => setSettingsOpen(false)} onSave={saveSettings} onError={showError} api={api} />}
    {snapshot.prompt?.kind === 'passphrase' && <PassphraseDialog prompt={snapshot.prompt} onRespond={respondPrompt} />}
  </div>
}

function DisconnectedState({ onSettings }: { onSettings: () => void }) { return <div className="disconnected-state"><div className="node-scene" aria-hidden="true"><i /><i /><i /><b /><b /></div><h2>Соединение не установлено</h2><p>Выберите профиль, укажите порт и подключитесь. Команды в терминале запускаются только после открытия SSH-сессии.</p><button type="button" className="secondary-button" onClick={onSettings}><Settings2 size={17} />Настроить профиль</button></div> }
function FileUnavailable({ state }: { state: ConnectionState }) { const body = state.phase !== 'connected' ? 'Подключитесь к серверу, чтобы открыть удалённые файлы.' : state.sftpError || 'Сервер не открыл канал SFTP.'; return <div className="content-empty"><HardDriveUpload size={33} /><strong>{state.phase !== 'connected' ? 'SFTP ожидает подключения' : 'SFTP недоступен'}</strong><p>{body}</p></div> }
function TransferList({ transfers, onCancel }: { transfers: Transfer[]; onCancel: (id: string) => void }) { const recent = transfers.slice(-5); if (!recent.length) return null; return <section className="transfers" aria-label="Передачи файлов"><h2>Передачи</h2>{recent.map(item => <div className="transfer" key={item.id}><div><span>{item.direction === 'upload' ? <Upload size={16} /> : <Download size={16} />}</span><strong>{item.name}</strong><small>{item.status === 'done' ? 'Готово' : item.status === 'cancelled' ? 'Отменено' : item.status === 'error' ? item.error || 'Ошибка передачи' : `${sizeFormat(item.bytes)} из ${sizeFormat(item.size)}`}</small></div>{item.status === 'active' && <button type="button" onClick={() => onCancel(item.id)} aria-label={`Отменить ${item.name}`}><X size={16} /></button>}<div className="progress"><i style={{ width: `${item.status === 'done' ? 100 : item.size ? Math.min(100, (item.bytes / item.size) * 100) : 0}%` }} /></div></div>)}</section> }

function ThemeSwitch({ theme, disabled, onChange }: { theme: Theme; disabled: boolean; onChange: (theme: Theme) => void }) {
  return <div className="theme-switch" role="group" aria-label="Тема оформления"><button type="button" aria-pressed={theme === 'light'} disabled={disabled} onClick={() => onChange('light')}><Sun size={15} />Светлая</button><button type="button" aria-pressed={theme === 'dark'} disabled={disabled} onClick={() => onChange('dark')}><Moon size={15} />Тёмная</button></div>
}
type PasswordDraft = { value: string; dirty: boolean; remember: boolean; clear: boolean }
function SettingsModal({ initial, credentials, locked, theme, themeSaving, onThemeChange, onClose, onSave, onError, api }: { initial: Settings; credentials: CredentialsSnapshot; locked: boolean; theme: Theme; themeSaving: boolean; onThemeChange: (theme: Theme) => void; onClose: () => void; onSave: (settings: Settings, passwords?: PasswordUpdate[]) => Promise<Settings>; onError: (error: unknown, fallback?: string) => void; api: typeof browserPreviewApi }) {
  const [settings, setSettings] = useState<Settings>(() => structuredClone(initial))
  const [saving, setSaving] = useState(false)
  const [passwords, setPasswords] = useState<Record<string, PasswordDraft>>({})
  const [passwordVisible, setPasswordVisible] = useState(false)
  const profile = settings.profiles.find(item => item.id === settings.activeProfileId)
  const original = initial.profiles.find(item => item.id === profile?.id)
  const sameIdentity = profile?.endpoint === original?.endpoint && profile?.username === original?.username
  const credential = sameIdentity && profile ? credentials.byProfile[profile.id] : undefined
  const password = profile ? passwords[profile.id] ?? { value: '', dirty: false, clear: false, remember: credential?.storage === 'saved' } : { value: '', dirty: false, clear: false, remember: false }
  const updatePassword = (patch: Partial<PasswordDraft>) => { if (profile && !locked) setPasswords(current => ({ ...current, [profile.id]: { ...password, ...patch, dirty: true } })) }
  const update = (patch: Partial<Profile>) => {
    if (locked) return
    if (profile && ('username' in patch || 'endpoint' in patch)) setPasswords(current => { const next = { ...current }; delete next[profile.id]; return next })
    setSettings(current => ({ ...current, profiles: current.profiles.map(item => item.id === current.activeProfileId ? { ...item, ...patch } : item) }))
  }
  const choose = async (kind: 'certificate' | 'tlsKey' | 'sshKey', field: keyof Pick<Profile, 'certificatePath' | 'tlsKeyPath' | 'sshKeyPath'>) => { if (locked) return; try { const path = await api.chooseFile(kind); if (path) update({ [field]: path }) } catch (error) { onError(error, 'Не удалось выбрать файл') } }
  const save = async () => {
    if (!profile || locked) return
    const normalized = { ...settings, profiles: settings.profiles.map(cleanProfile) }
    if (!profile.name.trim()) { onError(new Error('Укажите имя профиля')); return }
    const updates: PasswordUpdate[] = Object.entries(passwords).filter(([id, draft]) => draft.dirty && settings.profiles.some(item => item.id === id)).map(([profileId, draft]) => draft.clear ? { profileId, action: 'clear' } : draft.value ? { profileId, action: 'set', password: draft.value, remember: draft.remember } : { profileId, action: 'keep', remember: draft.remember })
    try { setSaving(true); await onSave(normalized, updates); setPasswords({}); onClose() } catch { /* state set by parent */ } finally { setSaving(false) }
  }
  const add = () => { if (locked) return; const next = newProfile(settings.profiles.length + 1); setSettings(current => ({ ...current, profiles: [...current.profiles, next], activeProfileId: next.id })) }
  const remove = () => { if (locked || settings.profiles.length < 2 || !profile) return; const remaining = settings.profiles.filter(item => item.id !== profile.id); setSettings({ ...settings, profiles: remaining, activeProfileId: remaining[0]?.id ?? '' }) }
  return <Modal title="Настройки подключения" onClose={onClose}>
    <div className="appearance-settings"><span>Тема оформления</span><ThemeSwitch theme={theme} disabled={themeSaving} onChange={onThemeChange} /></div>
    <div className="settings-layout">
      <aside className="profile-list">
        <div><span>Профили</span><button type="button" className="icon-button" onClick={add} disabled={locked} aria-label="Добавить профиль" title="Добавить профиль"><Plus size={17} /></button></div>
        {settings.profiles.map(item => <button key={item.id} type="button" className={item.id === settings.activeProfileId ? 'chosen' : ''} onClick={() => setSettings(current => ({ ...current, activeProfileId: item.id }))}>{item.name || 'Без имени'}</button>)}
      </aside>
      {profile && <div className="settings-form">
        {locked && <p className="readonly-note"><Info size={16} />Параметры защищены во время подключения. Отключитесь, чтобы изменить профиль.</p>}
        <label>Имя профиля<input disabled={locked} value={profile.name} onChange={event => update({ name: event.target.value })} maxLength={80} /></label>
        <label>Адрес wstunnel<input disabled={locked} value={profile.endpoint} onChange={event => update({ endpoint: event.target.value })} placeholder="wss://host:port" /></label>
        <div className="connection-options">
          <label className="connection-option"><input type="checkbox" checked={profile.verifyTls !== false} disabled={locked} onChange={event => update({ verifyTls: event.target.checked })} /><span>Проверять TLS-сертификат relay</span></label>
          {profile.verifyTls === false && <p className="tls-warning" role="note"><CircleAlert size={17} /><span><strong>Режим старого скрипта</strong>TLS-шифрование и клиентский сертификат сохраняются, но подлинность relay не проверяется.</span></p>}
          <label className="connection-option"><input type="checkbox" checked={profile.useEnvironmentProxy === true} disabled={locked} onChange={event => update({ useEnvironmentProxy: event.target.checked })} /><span>Использовать HTTP proxy из окружения</span></label>
          <p className="option-help">По умолчанию подключение прямое. Включайте proxy, только если он нужен в вашей сети.</p>
        </div>
        <label>Локальный порт<input disabled={locked} type="number" min="0" max="65535" value={profile.port || ''} placeholder="не задан" onChange={event => update({ port: event.target.value ? Number(event.target.value) : 0 })} /></label>
        <div className="form-row"><label>Пользователь SSH<input disabled={locked} value={profile.username} onChange={event => update({ username: event.target.value })} placeholder="root" autoComplete="username" /></label><label>Пароль SSH<div className="password-input"><input aria-label="Пароль SSH" disabled={locked} type={passwordVisible ? 'text' : 'password'} value={password.value} autoComplete="new-password" maxLength={1024} placeholder={credential?.hasPassword && !password.clear ? 'Пароль задан; введите для замены' : 'Не задан'} onChange={event => updatePassword({ value: event.target.value, clear: false })} /><button className="icon-button" type="button" disabled={locked} aria-label={passwordVisible ? 'Скрыть пароль' : 'Показать пароль'} onClick={() => setPasswordVisible(value => !value)}>{passwordVisible ? <EyeOff size={16} /> : <Eye size={16} />}</button></div></label></div>
        <div className="password-options"><label className="connection-option"><input type="checkbox" checked={password.remember} disabled={locked || (!credentials.canPersist && credential?.storage !== 'saved')} onChange={event => updatePassword({ remember: event.target.checked })} /><span>Запомнить на этом компьютере</span></label>{(credential?.hasPassword || password.value) && <button type="button" className="quiet-button" disabled={locked} onClick={() => updatePassword({ value: '', clear: true, remember: false })}>Удалить пароль</button>}</div>
        <p className="option-help password-help">{password.clear ? 'Пароль будет удалён после сохранения.' : password.remember ? 'Пароль защищён хранилищем ОС и не отображается после сохранения.' : 'Без запоминания пароль доступен до выхода из приложения.'} Ключ пробуем первым, затем пароль.</p>
        {credential?.error && <p className="inline-error">{credential.error}</p>}
        {credentials.notice && <p className="inline-error">{credentials.notice}</p>}
        {!credentials.canPersist && <p className="option-help password-help">Защищённое хранилище ОС недоступно; пароль можно использовать без сохранения.</p>}
        <PathField disabled={locked} label="TLS сертификат" value={profile.certificatePath} onChoose={() => void choose('certificate', 'certificatePath')} />
        <PathField disabled={locked} label="TLS ключ" value={profile.tlsKeyPath} onChoose={() => void choose('tlsKey', 'tlsKeyPath')} />
        <PathField disabled={locked} label="SSH ключ" value={profile.sshKeyPath} onChoose={() => void choose('sshKey', 'sshKeyPath')} />
        {profile.sshKeyPath && <button type="button" className="quiet-button" disabled={locked} onClick={() => update({ sshKeyPath: '' })}>Убрать SSH-ключ</button>}
        <div className="modal-actions">{settings.profiles.length > 1 && <button type="button" className="danger-button" disabled={locked} onClick={remove}><Trash2 size={16} />Удалить</button>}<span /><button type="button" className="secondary-button" onClick={onClose}>Закрыть</button>{!locked && <button type="button" className="connect-button save-button" disabled={saving} onClick={() => void save()}>{saving && <LoaderCircle className="spin" size={16} />}Сохранить</button>}</div>
      </div>}
    </div>
  </Modal>
}
function PathField({ label, value, onChoose, disabled }: { label: string; value: string; onChoose: () => void; disabled: boolean }) { return <label className="path-field"><span>{label}</span><div><input value={value} readOnly placeholder="Файл не выбран" /><button type="button" disabled={disabled} onClick={onChoose} aria-label={`Выбрать: ${label}`}><Search size={17} />Выбрать</button></div></label> }
function PassphraseDialog({ prompt, onRespond }: { prompt: Extract<Prompt, { kind: 'passphrase' }>; onRespond: (id: string, result: string | null, usePassword?: boolean) => void }) { const [value, setValue] = useState(''); const close = () => { setValue(''); void onRespond(prompt.id, null) }; return <Modal title="Фраза для SSH-ключа" onClose={close}><form className="prompt-body" onSubmit={event => { event.preventDefault(); const result = value; setValue(''); void onRespond(prompt.id, result) }}><FileKey2 size={28} /><p>Введите фразу для ключа <strong>{prompt.keyName}</strong>. Значение не сохраняется.</p><label>Фраза<input autoFocus type="password" value={value} onChange={event => setValue(event.target.value)} autoComplete="current-password" /></label><div className="modal-actions">{prompt.canUsePassword && <button type="button" className="secondary-button" onClick={() => { setValue(''); void onRespond(prompt.id, null, true) }}>Использовать пароль SSH</button>}<span /><button type="button" className="secondary-button" onClick={close}>Отменить</button><button type="submit" className="connect-button save-button">Продолжить</button></div></form></Modal> }
