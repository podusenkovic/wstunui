import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { Server, type AuthContext, type Connection } from 'ssh2'
import type { AddressInfo } from 'node:net'
import { SshSession, type SshCredentials } from '../src/main/services/ssh-session'
import type { AppEvent, Profile } from '../src/shared/contracts'

let key: Buffer
beforeAll(() => { key = Buffer.from(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' })) })
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const action of cleanup.splice(0)) await action() })
async function localServer(auth: (context: AuthContext) => void = context => { if (context.method === 'publickey') context.accept(); else context.reject(['publickey']) }, hostKey?: Buffer): Promise<number> {
  const connections = new Set<Connection>()
  const server = new Server({ hostKeys: [hostKey ?? key] }, client => {
    connections.add(client)
    client.on('error', () => {})
    client.on('close', () => connections.delete(client))
    client.on('authentication', auth)
    client.on('ready', () => {
      client.on('session', accept => {
        const session = accept()
        session.on('pty', acceptPty => acceptPty?.())
        session.on('window-change', acceptWindow => acceptWindow?.())
        session.on('shell', acceptShell => {
          const stream = acceptShell(); stream.write('test-shell-ready\r\n')
          stream.on('data', (data: Buffer) => { if (data.toString() === 'exit\r') stream.end(); else stream.write(`echo:${data.toString()}`) })
        })
        session.on('sftp', (_acceptSftp, reject) => reject())
      })
    })
  })
  server.on('error', () => {})
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => { for (const client of connections) client.end(); await new Promise<void>(resolve => server.close(() => resolve())) })
  return (server.address() as AddressInfo).port
}
function profile(port: number): Profile { return { id: 'test', name: 'Synthetic local test', endpoint: 'wss://unit-test.invalid', port, username: 'root', certificatePath: '', tlsKeyPath: '', sshKeyPath: '' } }
function waitFor(predicate: () => boolean): Promise<void> {
  const end = Date.now() + 3000
  return new Promise((resolve, reject) => {
    const check = () => { if (predicate()) resolve(); else if (Date.now() > end) reject(new Error('Timed out waiting for test event')); else setTimeout(check, 10) }
    check()
  })
}
function session(emit: (event: AppEvent) => void = () => {}, closed = () => {}): SshSession {
  const ssh = new SshSession(emit, () => {}, closed)
  cleanup.unshift(async () => ssh.close())
  return ssh
}
const signal = () => new AbortController().signal
const password = 'synthetic-password-only'

describe('actual local SSH protocol (synthetic keys and passwords only)', () => {
  it('accepts an unknown host silently, opens PTY, exchanges data and reports unavailable SFTP', async () => {
    const port = await localServer()
    const events: AppEvent[] = []; let shellClosed = false
    const ssh = session(event => events.push(event), () => { shellClosed = true })
    const handshake = vi.fn()
    await ssh.connect(profile(port), { privateKey: key }, signal(), handshake)
    expect(handshake).toHaveBeenCalledTimes(1)
    expect(events.some(event => event.type === 'prompt')).toBe(false)
    await ssh.openShell()
    await waitFor(() => events.some(event => event.type === 'terminal' && event.data.includes('test-shell-ready')))
    ssh.input('hello\r'); ssh.resize(120, 40)
    await waitFor(() => events.some(event => event.type === 'terminal' && event.data.includes('echo:hello')))
    for (const event of events) if (event.type === 'terminal') ssh.ack(event.sequence)
    await expect(ssh.getSftp()).rejects.toThrow('SFTP')
    ssh.input('exit\r'); await waitFor(() => shellClosed)
  })
  it('accepts a changed host key on the next connection without prompts', async () => {
    const ssh = session()
    await ssh.connect(profile(await localServer()), { privateKey: key }, signal())
    ssh.close()
    const otherKey = Buffer.from(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }))
    await ssh.connect(profile(await localServer(undefined, otherKey)), { privateKey: key }, signal())
    await ssh.openShell()
  })
  it('supports password-only authentication', async () => {
    const attempts: string[] = []
    const port = await localServer(context => {
      attempts.push(context.method)
      if (context.method === 'password' && context.password === password) context.accept()
      else context.reject(['password'])
    })
    await session().connect(profile(port), { password }, signal())
    expect(attempts).toEqual(['password'])
  })
  it('falls back to password after key rejection', async () => {
    const attempts: string[] = []
    const port = await localServer(context => {
      attempts.push(context.method)
      if (context.method === 'password' && context.password === password) context.accept()
      else context.reject(['password'])
    })
    await session().connect(profile(port), { privateKey: key, password }, signal())
    expect(attempts).toEqual(['publickey', 'password'])
  })
  it('never sends a password when the key succeeds', async () => {
    const attempts: string[] = []
    const port = await localServer(context => { attempts.push(context.method); if (context.method === 'publickey') context.accept(); else context.reject() })
    await session().connect(profile(port), { privateKey: key, password }, signal())
    expect(attempts.every(method => method === 'publickey')).toBe(true)
  })
  it('reports authentication rejection after one wrong password without echoing the secret', async () => {
    const attempts: string[] = []
    const port = await localServer(context => { attempts.push(context.method); context.reject(['password']) })
    const handshake = vi.fn()
    await expect(session().connect(profile(port), { password }, signal(), handshake)).rejects.toThrow('не принял данные')
    expect(handshake).toHaveBeenCalledOnce()
    expect(attempts).toEqual(['password'])
  })
  it('does not try methods that the server does not offer', async () => {
    const attempts: string[] = []
    const port = await localServer(context => { attempts.push(context.method); context.reject(['publickey']) })
    await expect(session().connect(profile(port), { privateKey: key, password }, signal())).rejects.toThrow('не принял данные')
    expect(attempts).toEqual(['publickey'])
  })
  it('supports one hidden password keyboard-interactive challenge', async () => {
    const responses: string[][] = []
    const port = await localServer(context => {
      if (context.method !== 'keyboard-interactive') { context.reject(['keyboard-interactive']); return }
      context.prompt([{ prompt: 'Password: ', echo: false }], answers => {
        responses.push(answers)
        if (answers[0] === password) context.accept(); else context.reject(['keyboard-interactive'])
      })
    })
    await session().connect(profile(port), { password }, signal())
    expect(responses).toEqual([[password]])
  })
  it.each([
    [{ prompt: 'Verification code: ', echo: false }],
    [{ prompt: 'Password: ', echo: true }],
    [{ prompt: 'Password: ', echo: false }, { prompt: 'OTP: ', echo: false }],
  ].map(prompts => ({ prompts })))('never submits a password to an unsupported challenge %j', async ({ prompts }) => {
    const responses: string[][] = []
    const port = await localServer(context => {
      if (context.method !== 'keyboard-interactive') { context.reject(['keyboard-interactive']); return }
      context.prompt(prompts, answers => { responses.push(answers); context.reject() })
    })
    await expect(session().connect(profile(port), { password }, signal())).rejects.toThrow('неподдерживаемое')
    expect(responses.flat()).not.toContain(password)
  })
  it('never repeats the password for a second keyboard-interactive prompt', async () => {
    const responses: string[][] = []
    const port = await localServer(context => {
      if (context.method !== 'keyboard-interactive') { context.reject(['keyboard-interactive']); return }
      context.prompt([{ prompt: 'Password: ', echo: false }], answers => {
        responses.push(answers)
        context.prompt([{ prompt: 'Password again: ', echo: false }], second => { responses.push(second); context.reject() })
      })
    })
    await expect(session().connect(profile(port), { password }, signal())).rejects.toThrow('один запрос')
    expect(responses.filter(answers => answers.includes(password))).toHaveLength(1)
  })
  it('can cancel while authentication is pending', async () => {
    let attempted = false
    const port = await localServer(() => { attempted = true })
    const abort = new AbortController()
    const result = session().connect(profile(port), { password }, abort.signal)
    const assertion = expect(result).rejects.toThrow('отменено')
    await waitFor(() => attempted); abort.abort(); await assertion
  })
  it('rejects a missing credential without opening a connection', async () => {
    const credentials: SshCredentials = {}
    await expect(session().connect(profile(1), credentials, signal())).rejects.toThrow('укажите пароль')
  })
})
