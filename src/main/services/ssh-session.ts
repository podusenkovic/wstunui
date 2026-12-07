import { Client, utils, type ClientChannel, type SFTPWrapper } from 'ssh2'
import { StringDecoder } from 'node:string_decoder'
import type { AppEvent, Profile } from '../../shared/contracts'

export function validatePrivateKey(bytes: Buffer, passphrase?: string): 'encrypted' | 'valid' {
  const parsed = utils.parseKey(bytes, passphrase)
  if (parsed instanceof Error) {
    if (!passphrase && /encrypted|passphrase/i.test(parsed.message)) return 'encrypted'
    throw new Error(passphrase ? 'Не удалось расшифровать SSH-ключ. Проверьте парольную фразу.' : 'SSH-ключ не поддерживается или повреждён.')
  }
  return 'valid'
}
export interface SshCredentials { privateKey?: Buffer; passphrase?: string; password?: string }
export class SshSession {
  private client: Client | null = null
  private channel: ClientChannel | null = null
  private sftp: SFTPWrapper | null = null
  private openingShell: Promise<void> | null = null
  private openingSftp: Promise<SFTPWrapper> | null = null
  private alive = false
  private sequence = 0
  private pending = new Map<number, number>()
  private pendingBytes = 0
  private cols = 100
  private rows = 30
  constructor(private emit: (event: AppEvent) => void, private lost: (reason: string) => void, private shellClosed: () => void) {}
  async connect(profile: Profile, credentials: SshCredentials, signal: AbortSignal, onHandshake: () => void = () => {}): Promise<void> {
    if (signal.aborted) throw new Error('Подключение отменено')
    const methods: Array<'publickey' | 'password' | 'keyboard-interactive'> = []
    if (credentials.privateKey) methods.push('publickey')
    if (credentials.password) methods.push('password', 'keyboard-interactive')
    if (!methods.length) throw new Error('Выберите SSH-ключ или укажите пароль пользователя')
    const client = new Client()
    this.client = client
    this.alive = true
    await new Promise<void>((resolve, reject) => {
      let ready = false
      let nextMethod = 0
      let passwordChallengeAnswered = false
      client.once('handshake', onHandshake)
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        if (!passwordChallengeAnswered && credentials.password && prompts.length === 1 && !prompts[0].echo && /password|пароль/i.test(prompts[0].prompt) && !/otp|one.time|verification|token|code/i.test(prompts[0].prompt)) {
          passwordChallengeAnswered = true
          finish([credentials.password])
        } else {
          finish([])
          signal.removeEventListener('abort', abort)
          reject(new Error('SSH запрашивает многошаговый вход или неподдерживаемое подтверждение. Разрешён только один запрос пароля.'))
          client.destroy()
        }
      })
      const abort = () => { reject(new Error('Подключение отменено')); client.destroy() }
      signal.addEventListener('abort', abort, { once: true })
      client.on('ready', () => { ready = true; signal.removeEventListener('abort', abort); resolve() })
      client.on('error', (error: Error & { level?: string }) => {
        const text = error.level === 'client-authentication' ? 'SSH не принял данные входа. Проверьте пользователя, ключ или пароль и разрешённые сервером способы входа.' : 'Не удалось установить SSH-соединение. Проверьте порт устройства и доступность туннеля.'
        if (!ready) { signal.removeEventListener('abort', abort); reject(new Error(text)) }
        else if (this.alive && this.client === client) this.lost(text)
      })
      client.on('close', () => {
        signal.removeEventListener('abort', abort)
        if (!ready) reject(new Error('SSH-соединение закрыто до завершения подключения'))
        else if (this.alive && this.client === client) this.lost('Удалённое устройство закрыло SSH-соединение')
      })
      try {
        client.connect({
          host: '127.0.0.1', port: profile.port, username: profile.username, ...credentials,
          tryKeyboard: Boolean(credentials.password),
          authHandler: (methodsLeft, _partial) => {
            while (nextMethod < methods.length) {
              const method = methods[nextMethod++]
              if (!methodsLeft || methodsLeft.includes(method)) return method
            }
            return false
          },
          readyTimeout: 120000, keepaliveInterval: 15000, keepaliveCountMax: 3,
          // Product policy: no host-key pinning, prompts or known-hosts dependency.
          hostVerifier: () => true,
        })
      } catch { signal.removeEventListener('abort', abort); reject(new Error('Не удалось загрузить SSH-ключ')) }
    }).catch(error => {
      if (this.client === client) this.close()
      else client.destroy()
      throw error
    })
    if (signal.aborted) { this.close(); throw new Error('Подключение отменено') }
  }
  openShell(): Promise<void> {
    if (this.openingShell) return this.openingShell
    const opening = this.doOpenShell()
    this.openingShell = opening
    void opening.finally(() => { if (this.openingShell === opening) this.openingShell = null }).catch(() => {})
    return opening
  }
  private async doOpenShell(): Promise<void> {
    const client = this.client
    if (!client || !this.alive) throw new Error('Сначала подключитесь к устройству')
    if (this.channel) return
    const channel = await new Promise<ClientChannel>((resolve, reject) => {
      let expired = false
      const timer = setTimeout(() => { expired = true; reject(new Error('Устройство не ответило на запрос терминала')) }, 10000)
      client.shell({ term: 'xterm-256color', cols: this.cols, rows: this.rows }, (error, stream) => {
        clearTimeout(timer)
        if (expired) { stream?.close(); return }
        if (error) reject(new Error('Устройство не открыло SSH-терминал'))
        else resolve(stream)
      })
    })
    if (client !== this.client || !this.alive) { channel.close(); throw new Error('Соединение закрыто') }
    this.channel = channel
    this.pending.clear(); this.pendingBytes = 0
    const decoder = new StringDecoder('utf8')
    const write = (buffer: Buffer) => {
      if (this.channel !== channel) return
      for (let offset = 0; offset < buffer.length; offset += 16384) {
        const data = decoder.write(buffer.subarray(offset, offset + 16384))
        if (!data) continue
        const sequence = ++this.sequence
        const size = Buffer.byteLength(data)
        this.pending.set(sequence, size); this.pendingBytes += size
        this.emit({ type: 'terminal', data, sequence })
      }
      if (this.pendingBytes >= 256 * 1024) { channel.pause(); channel.stderr.pause() }
    }
    channel.on('data', write)
    channel.stderr.on('data', write)
    channel.on('error', () => { channel.close() })
    channel.on('close', () => {
      if (this.channel !== channel) return
      this.channel = null
      this.pending.clear(); this.pendingBytes = 0
      if (this.alive) this.shellClosed()
    })
  }
  input(data: string): void { if (this.channel?.writable) this.channel.write(data) }
  resize(cols: number, rows: number): void { this.cols = cols; this.rows = rows; this.channel?.setWindow(rows, cols, 0, 0) }
  ack(sequence: number): void {
    const size = this.pending.get(sequence)
    if (size === undefined) return
    this.pending.delete(sequence); this.pendingBytes -= size
    if (this.pendingBytes < 64 * 1024) { this.channel?.resume(); this.channel?.stderr.resume() }
  }
  getSftp(): Promise<SFTPWrapper> {
    if (this.sftp) return Promise.resolve(this.sftp)
    if (this.openingSftp) return this.openingSftp
    const opening = this.doGetSftp()
    this.openingSftp = opening
    void opening.finally(() => { if (this.openingSftp === opening) this.openingSftp = null }).catch(() => {})
    return opening
  }
  private async doGetSftp(): Promise<SFTPWrapper> {
    const client = this.client
    if (!client || !this.alive) throw new Error('SSH-соединение закрыто')
    return new Promise((resolve, reject) => {
      let expired = false
      const timer = setTimeout(() => { expired = true; reject(new Error('Устройство не отвечает на запрос SFTP. Проверьте наличие SFTP subsystem.')) }, 10000)
      client.sftp((error, sftp) => {
        clearTimeout(timer)
        if (expired || client !== this.client || !this.alive) { sftp?.end(); reject(new Error('Соединение закрыто')); return }
        if (error) return reject(new Error('SFTP недоступен на устройстве. Нужна настроенная SFTP subsystem; терминал продолжает работать.'))
        this.sftp = sftp
        sftp.on('error', () => { if (this.sftp === sftp) this.sftp = null })
        sftp.on('close', () => { if (this.sftp === sftp) this.sftp = null })
        resolve(sftp)
      })
    })
  }
  close(): void {
    this.alive = false
    this.openingShell = null; this.openingSftp = null
    this.channel?.destroy(); this.channel = null
    this.sftp?.end(); this.sftp = null
    const client = this.client; this.client = null
    client?.destroy()
    this.pending.clear(); this.pendingBytes = 0
  }
}
