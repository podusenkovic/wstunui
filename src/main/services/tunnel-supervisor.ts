import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, createConnection } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import type { Profile } from '../../shared/contracts'

export function tunnelArgs(profile: Profile): string[] {
  if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) throw new Error('Укажите порт от 1 до 65535')
  const endpoint = new URL(profile.endpoint)
  if (endpoint.protocol !== 'wss:' || endpoint.username || endpoint.password) throw new Error('Нужен защищённый wss:// адрес')
  return ['client', ...(profile.verifyTls === false ? [] : ['--tls-verify-certificate']), '--local-to-remote', `tcp://127.0.0.1:${profile.port}:localhost:${profile.port}`, profile.endpoint,
    '--tls-private-key', profile.tlsKeyPath, '--tls-certificate', profile.certificatePath]
}
export function tunnelEnvironment(profile: Pick<Profile, 'useEnvironmentProxy'>, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...environment, NO_COLOR: '1', RUST_LOG: 'info' }
  // Explicit opt-in prevents a GUI started by a shell/IDE from silently inheriting a proxy.
  if (profile.useEnvironmentProxy !== true) for (const name of Object.keys(next)) if (/proxy/i.test(name)) delete next[name]
  return next
}
export function tunnelFailureMessage(text: string): string | null {
  const status = /Invalid status code:\s*(\d{3})/i.exec(text)?.[1]
  if (status) return `Relay отклонил WebSocket-подключение (HTTP ${status}). Проверьте актуальный порт устройства и выбранные TLS-сертификат и ключ. SSH-соединение ещё не установлено.`
  if (/UnknownIssuer|unknown issuer|unable to verify.*certificate|unable to verify the first certificate|certificate verify failed/i.test(text)) return 'Не удалось проверить TLS-сертификат relay: неизвестный центр сертификации. Проверьте сертификат с администратором. Режим старого скрипта отключает эту проверку.'
  if (/CertificateExpired|certificate has expired|certificate expired/i.test(text)) return 'TLS-сертификат просрочен. Проверьте сертификаты relay и клиента, а также дату на компьютере.'
  return null
}
export async function assertPortFree(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const server = createServer()
    server.once('error', () => reject(new Error(`Локальный порт ${port} занят или недоступен. Закройте другой туннель.`)))
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(e => e ? reject(e) : resolve()))
  })
}
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Подключение отменено'))
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); resolve() }
    const aborted = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); reject(new Error('Подключение отменено')) }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', aborted, { once: true })
  })
}
export class TunnelSupervisor {
  private child: ChildProcess | null = null
  private stopping = false
  private relayFailure: string | null = null
  connectionFailure(): string | null { return this.relayFailure }
  constructor(private log: (text: string) => void, private unexpectedExit: (message: string) => void) {}
  async start(binary: string, profile: Profile, signal: AbortSignal): Promise<void> {
    this.relayFailure = null
    const args = tunnelArgs(profile)
    await assertPortFree(profile.port)
    if (signal.aborted) throw new Error('Подключение отменено')
    this.stopping = false
    const child = spawn(binary, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: tunnelEnvironment(profile) })
    this.child = child
    let failure = ''
    const record = (text: string) => {
      if (this.child !== child || this.stopping) return
      this.relayFailure = tunnelFailureMessage(text) ?? this.relayFailure
      this.log(text)
    }
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder('utf8')
      let pending = ''
      stream?.on('data', (buffer: Buffer) => {
        pending += decoder.write(buffer)
        const lines = pending.split(/\r?\n/)
        pending = (lines.pop() ?? '').slice(-4000)
        for (const line of lines.slice(-50)) if (line.trim()) record(line)
      })
      stream?.on('end', () => { if (pending.trim()) record(pending + decoder.end()) })
    }
    child.on('error', () => { failure = 'Не удалось запустить wstunnel'; if (!this.stopping && this.child === child) this.unexpectedExit(failure) })
    child.on('exit', (code, termination) => {
      if (this.child !== child) return
      this.child = null
      failure = this.relayFailure ?? `wstunnel завершился (${termination ?? code ?? 'unknown'}). Проверьте журнал и сертификаты.`
      if (!this.stopping) this.unexpectedExit(failure)
    })
    const deadline = Date.now() + 12000
    while (Date.now() < deadline) {
      if (failure || !this.child) throw new Error(failure || 'Туннель остановлен')
      const ready = await new Promise<boolean>(resolve => {
        const socket = createConnection({ host: '127.0.0.1', port: profile.port })
        const finish = (ok: boolean) => { socket.destroy(); resolve(ok) }
        socket.once('connect', () => finish(true)); socket.once('error', () => finish(false)); socket.setTimeout(250, () => finish(false))
      })
      if (ready) return
      await delay(150, signal)
    }
    throw new Error('wstunnel не открыл локальный порт за 12 секунд')
  }
  async stop(): Promise<void> {
    this.stopping = true
    const child = this.child
    if (!child) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 2500)
      const final = setTimeout(() => { cleanup(); resolve() }, 5000)
      const cleanup = () => { clearTimeout(timer); clearTimeout(final); child.removeListener('exit', done) }
      const done = () => { cleanup(); resolve() }
      child.once('exit', done)
      child.kill('SIGTERM')
    })
    if (this.child === child) this.child = null
  }
}
