import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AppEvent, ConnectionState, PasswordUpdate, Profile, Prompt, Settings, Snapshot, Theme } from '../shared/contracts'
import { passwordUpdateSchema, settingsSchema } from '../shared/schemas'
import { ProfileStore } from './services/profile-store'
import { CredentialStore, type SecretCrypto } from './services/credential-store'
import { BoundedLog } from './services/bounded-log'
import { TunnelSupervisor } from './services/tunnel-supervisor'
import { SshSession, validatePrivateKey } from './services/ssh-session'
import { TransferService } from './services/transfer-service'
import { resolveBinary } from './services/bundled-binary'

type PromptAnswer = { passphrase?: string; usePassword?: boolean } | null
export class Controller {
  readonly profiles: ProfileStore
  readonly credentials: CredentialStore
  readonly ssh: SshSession
  readonly transfers: TransferService
  readonly log: BoundedLog
  private tunnel: TunnelSupervisor
  private state: ConnectionState = { phase: 'idle', message: 'Готово к подключению', sftp: 'idle', shell: 'idle' }
  private abort: AbortController | null = null
  private stopping: Promise<void> | null = null
  private saving = false
  private prompt: Prompt | null = null
  private promptResolver: ((value: PromptAnswer) => void) | null = null
  private binaryAvailable = false
  private generation = 0
  constructor(private options: { configPath: string; credentialsPath: string; crypto?: SecretCrypto; home: string; resources: string; version: string; emit: (event: AppEvent) => void }) {
    this.profiles = new ProfileStore(options.configPath, options.home)
    this.credentials = new CredentialStore(options.credentialsPath, options.crypto)
    this.log = new BoundedLog(value => options.emit({ type: 'log', value }))
    this.tunnel = new TunnelSupervisor(text => this.log.add('tunnel', 'info', text), text => { void this.fail(text) })
    this.ssh = new SshSession(options.emit, text => { void this.fail(text) }, () => { this.setState({ shell: 'closed' }); this.log.add('ssh', 'info', 'Терминал закрыт. Соединение для файлов остаётся доступно.') })
    this.transfers = new TransferService(value => options.emit({ type: 'transfer', value }))
  }
  async init(): Promise<void> {
    await this.profiles.load()
    await this.credentials.load()
    try { await resolveBinary(this.options.resources); this.binaryAvailable = true } catch { this.log.add('app', 'warn', 'wstunnel ещё не подготовлен. Выполните npm run prepare:tunnel перед подключением.') }
    this.log.add('app', 'info', 'Приложение готово. Выберите порт устройства и сертификаты.')
  }
  snapshot(): Snapshot { return { settings: this.profiles.get(), credentials: this.credentials.snapshot(this.profiles.get().profiles), connection: { ...this.state }, logs: this.log.get(), transfers: this.transfers.get(), prompt: this.prompt, version: this.options.version, platform: process.platform, binaryAvailable: this.binaryAvailable } }
  private emitCredentials(): void { this.options.emit({ type: 'credentials', value: this.credentials.snapshot(this.profiles.get().profiles) }) }
  private setState(update: Partial<ConnectionState>): void { this.state = { ...this.state, ...update }; this.options.emit({ type: 'connection', value: { ...this.state } }) }
  isIdle(): boolean { return this.state.phase === 'idle' || this.state.phase === 'error' }
  async setTheme(theme: Theme): Promise<Theme> {
    await this.profiles.update(current => ({ ...current, theme }))
    this.options.emit({ type: 'theme', value: theme })
    return theme
  }
  async saveSettings(settings: Settings, passwords: PasswordUpdate[] = []): Promise<Settings> {
    if (!this.isIdle() || this.saving) throw new Error('Отключитесь от устройства перед изменением настроек')
    this.saving = true
    try {
      const next = settingsSchema.parse(settings)
      const updates = passwords.map(value => passwordUpdateSchema.parse(value))
      if (new Set(updates.map(value => value.profileId)).size !== updates.length || updates.some(value => !next.profiles.some(profile => profile.id === value.profileId))) throw new Error('Некорректное изменение пароля')
      const previous = this.profiles.get()
      // Persist only profile changes; an older modal cannot roll back the global theme.
      const saved = await this.profiles.update(current => ({ ...current, profiles: next.profiles, activeProfileId: next.activeProfileId }))
      try { await this.credentials.reconcile(saved.profiles, updates) }
      catch (error) {
        await this.profiles.update(current => ({ ...current, profiles: previous.profiles, activeProfileId: previous.activeProfileId }))
        throw error
      }
      this.emitCredentials()
      return this.profiles.get()
    } finally { this.saving = false }
  }
  private async validateFile(label: string, path: string): Promise<void> {
    if (!path || !isAbsolute(path)) throw new Error(`Выберите ${label.toLowerCase()} в настройках профиля`)
    const metadata = await stat(path).catch(() => { throw new Error(`${label} не найден или недоступен. Выберите файл в настройках.`) })
    if (!metadata.isFile() || metadata.size > 2 * 1024 * 1024) throw new Error(`${label}: нужен обычный файл размером до 2 МБ`)
    if (label.includes('ключ') && process.platform !== 'win32' && (metadata.mode & 0o077)) this.log.add('app', 'warn', `${label} доступен другим пользователям. Рекомендуются права 0600; приложение не меняет их автоматически.`)
  }
  async connect(id: string): Promise<void> {
    if (!this.isIdle() || this.stopping || this.saving) throw new Error('Дождитесь завершения текущего подключения или сохранения')
    const profile = this.profiles.get().profiles.find(value => value.id === id)
    if (!profile) throw new Error('Профиль не найден')
    if (profile.port < 1) throw new Error('Укажите порт устройства от 1 до 65535')
    const generation = ++this.generation
    const abort = new AbortController()
    this.abort = abort
    const active = () => this.generation === generation && !abort.signal.aborted
    const ensure = () => { if (!active()) throw new Error('Подключение отменено') }
    this.log.setRedactions([profile.certificatePath, profile.tlsKeyPath, profile.sshKeyPath])
    this.setState({ phase: 'starting', profileId: id, message: 'Проверяем параметры подключения', sftp: 'idle', shell: 'idle', sftpError: undefined, connectedAt: undefined })
    let key: Buffer | undefined
    let passphrase: string | undefined
    let password: string | undefined
    let credentialError: string | undefined
    let handshakeReached = false
    try {
      const binary = await resolveBinary(this.options.resources)
      this.binaryAvailable = true
      ensure()
      await this.validateFile('TLS-сертификат', profile.certificatePath)
      await this.validateFile('TLS-ключ', profile.tlsKeyPath)
      ensure()
      try { password = await this.credentials.get(profile) }
      catch (error) { credentialError = error instanceof Error ? error.message : 'Введите пароль заново'; this.emitCredentials() }
      ensure()
      if (profile.sshKeyPath) {
        try {
          await this.validateFile('SSH-ключ', profile.sshKeyPath)
          ensure()
          key = await readFile(profile.sshKeyPath)
          ensure()
          if (validatePrivateKey(key) === 'encrypted') {
            const response = await this.ask({ id: randomUUID(), kind: 'passphrase', keyName: basename(profile.sshKeyPath), canUsePassword: Boolean(password) }, abort.signal)
            ensure()
            if (!response) throw new Error('Подключение отменено')
            if (response.usePassword && password) { key.fill(0); key = undefined }
            else {
              passphrase = response.passphrase
              if (!passphrase) throw new Error('Парольная фраза не введена')
              validatePrivateKey(key, passphrase)
            }
          }
        } catch (error) {
          ensure()
          if (error instanceof Error && error.message === 'Подключение отменено') throw error
          if (!password) throw new Error(credentialError ?? (error instanceof Error ? error.message : 'SSH-ключ недоступен'))
          key?.fill(0); key = undefined; passphrase = undefined
          this.log.add('ssh', 'info', 'SSH-ключ недоступен или не расшифрован. Используем пароль пользователя.')
        }
      }
      if (!key && !password) throw new Error(credentialError ?? 'Выберите SSH-ключ или укажите пароль пользователя в настройках')
      ensure()
      this.setState({ phase: 'starting', message: 'Запускаем защищённый туннель' })
      this.log.add('app', 'info', `Запуск туннеля для порта ${profile.port}`)
      if (profile.verifyTls === false) this.log.add('app', 'warn', 'Режим старого скрипта: подлинность TLS-сертификата relay не проверяется.')
      this.log.add('app', 'info', profile.useEnvironmentProxy === true ? 'HTTP proxy из окружения разрешён профилем' : 'Прямое подключение: proxy из окружения отключён')
      await this.tunnel.start(binary, profile, abort.signal)
      ensure()
      this.setState({ phase: 'connecting', message: 'Устанавливаем SSH-соединение' })
      await this.ssh.connect(profile, { privateKey: key, passphrase, password }, abort.signal, () => { handshakeReached = true })
      ensure()
      key?.fill(0); key = undefined; passphrase = undefined; password = undefined
      this.setState({ phase: 'connected', message: 'Устройство подключено', connectedAt: Date.now() })
      this.log.add('ssh', 'info', `SSH-соединение установлено (${profile.username}, порт ${profile.port})`)
      try { await this.ssh.openShell(); ensure(); this.setState({ shell: 'ready' }) }
      catch { if (active()) { this.setState({ shell: 'closed' }); this.log.add('ssh', 'warn', 'Не удалось открыть терминал. Можно повторить попытку.') } }
      ensure()
      try { await this.ssh.getSftp(); ensure(); this.setState({ sftp: 'ready' }) }
      catch { if (active()) this.setState({ sftp: 'unavailable', sftpError: 'SFTP недоступен. На устройстве должна быть настроена SFTP subsystem. Терминал работает независимо.' }) }
    } catch (error) {
      if (active()) {
        const relayFailure = !handshakeReached && this.state.phase === 'connecting' ? this.tunnel.connectionFailure() : null
        await this.fail(relayFailure ?? (error instanceof Error ? error.message : 'Подключение не выполнено'))
      }
    } finally { key?.fill(0); passphrase = undefined; password = undefined }
  }
  private async ask(prompt: Prompt, signal: AbortSignal): Promise<PromptAnswer> {
    if (signal.aborted) return null
    if (this.promptResolver) throw new Error('Другой запрос уже ожидает подтверждения')
    this.prompt = prompt
    this.setState({ phase: 'passphrase', message: 'Введите парольную фразу SSH-ключа' })
    this.options.emit({ type: 'prompt', value: prompt })
    return new Promise(resolve => {
      const finish = (value: PromptAnswer) => {
        clearTimeout(timer); signal.removeEventListener('abort', cancel)
        this.promptResolver = null; this.prompt = null
        this.options.emit({ type: 'prompt', value: null })
        resolve(value)
      }
      const cancel = () => finish(null)
      const timer = setTimeout(cancel, 110000)
      this.promptResolver = finish
      signal.addEventListener('abort', cancel, { once: true })
    })
  }
  respondPrompt(id: string, value: string | null, usePassword = false): void {
    if (!this.prompt || this.prompt.id !== id) throw new Error('Запрос больше не актуален')
    if (usePassword && !this.prompt.canUsePassword) throw new Error('Пароль пользователя не задан')
    this.promptResolver?.(usePassword ? { usePassword: true } : value === null ? null : { passphrase: value })
  }
  async reopenShell(): Promise<void> {
    if (this.state.phase !== 'connected') throw new Error('Подключитесь к устройству')
    await this.ssh.openShell()
    if (this.state.phase === 'connected') this.setState({ shell: 'ready' })
  }
  private async fail(text: string): Promise<void> {
    if (this.state.phase === 'stopping' || this.stopping || this.isIdle()) return
    this.log.add('app', 'error', text)
    await this.stop(text)
  }
  async disconnect(): Promise<void> { await this.stop() }
  private async stop(error?: string): Promise<void> {
    if (this.stopping) return this.stopping
    this.generation++
    this.abort?.abort(); this.abort = null
    this.promptResolver?.(null)
    this.setState({ phase: 'stopping', message: 'Закрываем соединение и передачи' })
    this.stopping = (async () => {
      await this.transfers.cancelAll()
      this.ssh.close()
      await this.tunnel.stop()
      this.setState({ phase: error ? 'error' : 'idle', message: error ?? 'Соединение закрыто', connectedAt: undefined, shell: 'idle', sftp: 'idle', sftpError: undefined })
      this.log.add('app', 'info', 'SSH и туннель остановлены')
    })()
    try { await this.stopping } finally { this.stopping = null }
  }
}
