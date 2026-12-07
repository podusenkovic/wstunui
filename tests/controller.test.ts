import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AppEvent, Profile } from '../src/shared/contracts'

const mocked = vi.hoisted(() => ({
  tunnelStart: vi.fn(), tunnelStop: vi.fn(), connectionFailure: vi.fn(), sshConnect: vi.fn(), sshClose: vi.fn(), shell: vi.fn(), sftp: vi.fn(), validate: vi.fn(),
}))
vi.mock('../src/main/services/bundled-binary', () => ({ resolveBinary: vi.fn(async () => '/synthetic/wstunnel') }))
vi.mock('../src/main/services/tunnel-supervisor', () => ({ TunnelSupervisor: class { start = mocked.tunnelStart; stop = mocked.tunnelStop; connectionFailure = mocked.connectionFailure } }))
vi.mock('../src/main/services/ssh-session', () => ({
  validatePrivateKey: mocked.validate,
  SshSession: class { connect = mocked.sshConnect; close = mocked.sshClose; openShell = mocked.shell; getSftp = mocked.sftp },
}))
import { Controller } from '../src/main/controller'
let root: string
let controller: Controller
let events: AppEvent[]
let profile: Profile
const password = 'synthetic-controller-password'
beforeEach(async () => {
  vi.resetAllMocks()
  mocked.validate.mockReturnValue('valid')
  mocked.tunnelStart.mockResolvedValue(undefined); mocked.tunnelStop.mockResolvedValue(undefined)
  mocked.sshConnect.mockImplementation(async (_p, _credentials, _signal, handshake) => { handshake?.() })
  mocked.shell.mockResolvedValue(undefined); mocked.sftp.mockResolvedValue({})
  root = await mkdtemp(join(tmpdir(), 'wstun-controller-test-'))
  for (const name of ['certificate', 'tls-key', 'ssh-key']) await writeFile(join(root, name), 'synthetic test input, never a real key', { mode: 0o600 })
  await writeFile(join(root, 'known-hosts.json'), '{corrupt legacy trust file')
  events = []
  controller = new Controller({ configPath: join(root, 'settings.json'), credentialsPath: join(root, 'credentials.json'), home: root, resources: root, version: 'test', emit: event => events.push(event) })
  await controller.init()
  profile = { id: 'test', name: 'Test', endpoint: 'wss://example.invalid', port: 2022, username: 'root', certificatePath: join(root, 'certificate'), tlsKeyPath: join(root, 'tls-key'), sshKeyPath: join(root, 'ssh-key') }
  await controller.saveSettings({ profiles: [profile], activeProfileId: profile.id })
})
afterEach(async () => { await controller.disconnect(); await rm(root, { recursive: true, force: true }) })
async function setProfile(patch: Partial<Profile>, addPassword = true) {
  profile = { ...profile, ...patch }
  await controller.saveSettings({ profiles: [profile], activeProfileId: 'test' }, addPassword ? [{ profileId: 'test', action: 'set', password, remember: false }] : [])
}
async function waitFor(predicate: () => boolean) {
  const end = Date.now() + 2000
  while (!predicate()) { if (Date.now() > end) throw new Error('test timed out'); await new Promise(resolve => setTimeout(resolve, 5)) }
}
describe('connection lifecycle', () => {
  it('does not mark connected before SSH is authenticated', async () => {
    let resolve!: () => void
    mocked.sshConnect.mockImplementation(() => new Promise<void>(done => { resolve = done }))
    const starting = controller.connect('test')
    await waitFor(() => mocked.sshConnect.mock.calls.length === 1)
    expect(controller.snapshot().connection.phase).toBe('connecting')
    resolve(); await starting
    expect(controller.snapshot().connection).toMatchObject({ phase: 'connected', sftp: 'ready', shell: 'ready' })
  })
  it('keeps SSH usable when the device does not offer SFTP', async () => {
    mocked.sftp.mockRejectedValue(new Error('not supported'))
    await controller.connect('test')
    expect(controller.snapshot().connection).toMatchObject({ phase: 'connected', sftp: 'unavailable', shell: 'ready' })
  })
  it('cleans up the child on an SSH failure and reports an actual failure', async () => {
    mocked.sshConnect.mockRejectedValue(new Error('test authentication failed'))
    await controller.connect('test')
    expect(controller.snapshot().connection).toMatchObject({ phase: 'error', message: 'test authentication failed' })
    expect(mocked.tunnelStop).toHaveBeenCalled(); expect(mocked.sshClose).toHaveBeenCalled()
  })
  it('reports a relay rejection rather than blaming an SSH key before reaching SSH', async () => {
    mocked.connectionFailure.mockReturnValue('Relay отклонил WebSocket-подключение (HTTP 400).')
    mocked.sshConnect.mockRejectedValue(new Error('generic SSH failure'))
    await controller.connect('test')
    expect(controller.snapshot().connection.message).toContain('HTTP 400')
  })
  it('never masks authentication failure with stale relay errors after handshake', async () => {
    await setProfile({ verifyTls: false }, false)
    mocked.connectionFailure.mockReturnValue('old relay error')
    mocked.sshConnect.mockImplementation(async (_p, _credentials, _signal, handshake) => { handshake(); throw new Error('authentication rejected') })
    await controller.connect('test')
    expect(controller.snapshot().connection).toMatchObject({ phase: 'error', message: 'authentication rejected' })
    expect(controller.snapshot().logs.some(entry => entry.level === 'warn' && entry.text.includes('Режим старого скрипта'))).toBe(true)
  })
  it('late startup completion cannot resurrect a disconnected session', async () => {
    let release!: () => void
    mocked.tunnelStart.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    const starting = controller.connect('test')
    await waitFor(() => mocked.tunnelStart.mock.calls.length > 0)
    await controller.disconnect(); release(); await starting
    expect(controller.snapshot().connection.phase).toBe('idle')
    expect(mocked.sshConnect).not.toHaveBeenCalled()
  })
  it('rejects profile mutation and duplicate connections but permits theme switching during a session', async () => {
    await controller.connect('test')
    await expect(controller.saveSettings({ profiles: [profile], activeProfileId: 'test' })).rejects.toThrow('Отключитесь')
    await expect(controller.connect('test')).rejects.toThrow('Дождитесь')
    await controller.setTheme('dark')
    expect(controller.snapshot().settings.theme).toBe('dark')
    expect(mocked.sshClose).not.toHaveBeenCalled()
  })
  it('never reads, modifies or prompts about the legacy host trust file', async () => {
    await controller.connect('test')
    expect(controller.snapshot().connection.phase).toBe('connected')
    expect(events.filter(event => event.type === 'prompt')).toEqual([])
    expect(await readFile(join(root, 'known-hosts.json'), 'utf8')).toBe('{corrupt legacy trust file')
  })
  it('does not roll back a new theme when an old settings modal saves', async () => {
    const stale = controller.snapshot().settings
    await Promise.all([controller.setTheme('dark'), controller.saveSettings(stale)])
    expect(controller.snapshot().settings.theme).toBe('dark')
    expect(JSON.parse(await readFile(join(root, 'settings.json'), 'utf8')).theme).toBe('dark')
  })
  it('validates password changes before persisting profile changes', async () => {
    const old = controller.snapshot().settings
    await expect(controller.saveSettings({ ...old, profiles: [{ ...profile, username: 'other' }] }, [{ profileId: 'unknown', action: 'clear' }])).rejects.toThrow('изменение пароля')
    expect(controller.snapshot().settings).toEqual(old)
  })
})

describe('controller key and password selection', () => {
  it('permits a password with no key and never includes it in snapshots, events or settings', async () => {
    await setProfile({ sshKeyPath: '' })
    await controller.connect('test')
    expect(mocked.sshConnect.mock.calls[0][1]).toEqual({ privateKey: undefined, passphrase: undefined, password })
    expect(controller.snapshot().connection.phase).toBe('connected')
    expect(JSON.stringify(controller.snapshot())).not.toContain(password)
    expect(JSON.stringify(events)).not.toContain(password)
    expect(await readFile(join(root, 'settings.json'), 'utf8')).not.toContain(password)
    expect(await readFile(join(root, 'credentials.json'), 'utf8')).not.toContain(password)
  })
  it.each(['missing', 'malformed'])('falls back to password for a %s key', async kind => {
    await setProfile(kind === 'missing' ? { sshKeyPath: join(root, 'missing-key') } : {})
    if (kind === 'malformed') mocked.validate.mockImplementation(() => { throw new Error('bad key') })
    await controller.connect('test')
    expect(mocked.sshConnect.mock.calls[0][1].privateKey).toBeUndefined()
    expect(mocked.sshConnect.mock.calls[0][1].password).toBe(password)
    expect(controller.snapshot().connection.phase).toBe('connected')
  })
  it('passes a valid key and fallback password together, then clears the key buffer', async () => {
    await setProfile({})
    let held: Buffer | undefined
    mocked.sshConnect.mockImplementation(async (_profile, credentials) => {
      held = credentials.privateKey
      expect(held!.toString()).toContain('synthetic test input')
      expect(credentials.password).toBe(password)
    })
    await controller.connect('test')
    expect(held!.every(value => value === 0)).toBe(true)
  })
  it('reports missing key credentials if no password is available', async () => {
    await setProfile({ sshKeyPath: '' }, false)
    await controller.connect('test')
    expect(controller.snapshot().connection).toMatchObject({ phase: 'error', message: expect.stringContaining('укажите пароль') })
    expect(mocked.tunnelStart).not.toHaveBeenCalled()
  })
  it('cancelling passphrase input does not silently send a stored password', async () => {
    await setProfile({})
    mocked.validate.mockReturnValue('encrypted')
    const starting = controller.connect('test')
    await waitFor(() => controller.snapshot().prompt?.kind === 'passphrase')
    controller.respondPrompt(controller.snapshot().prompt!.id, null)
    await starting
    expect(mocked.sshConnect).not.toHaveBeenCalled()
    expect(controller.snapshot().connection.message).toBe('Подключение отменено')
  })
  it('explicitly switches from an encrypted key to the user password', async () => {
    await setProfile({})
    mocked.validate.mockReturnValue('encrypted')
    const starting = controller.connect('test')
    await waitFor(() => controller.snapshot().prompt?.kind === 'passphrase')
    expect(controller.snapshot().prompt?.canUsePassword).toBe(true)
    controller.respondPrompt(controller.snapshot().prompt!.id, null, true)
    await starting
    expect(mocked.sshConnect.mock.calls[0][1]).toEqual({ privateKey: undefined, passphrase: undefined, password })
  })
  it('uses the stored user password when the key passphrase is wrong', async () => {
    await setProfile({})
    mocked.validate.mockImplementation((_key, phrase) => { if (phrase) throw new Error('wrong phrase'); return 'encrypted' })
    const starting = controller.connect('test')
    await waitFor(() => controller.snapshot().prompt?.kind === 'passphrase')
    controller.respondPrompt(controller.snapshot().prompt!.id, 'synthetic-wrong-phrase')
    await starting
    expect(mocked.sshConnect.mock.calls[0][1]).toEqual({ privateKey: undefined, passphrase: undefined, password })
    expect(JSON.stringify(events)).not.toContain('synthetic-wrong-phrase')
  })
  it('stop clears a pending passphrase prompt without starting SSH', async () => {
    mocked.validate.mockReturnValue('encrypted')
    const starting = controller.connect('test')
    await waitFor(() => controller.snapshot().prompt !== null)
    await controller.disconnect(); await starting
    expect(controller.snapshot().prompt).toBeNull()
    expect(controller.snapshot().connection.phase).toBe('idle')
    expect(mocked.sshConnect).not.toHaveBeenCalled()
  })
})
