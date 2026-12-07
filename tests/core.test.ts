import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { settingsSchema, remotePathSchema } from '../src/shared/schemas'
import { defaultSettings, ProfileStore } from '../src/main/services/profile-store'
import { BoundedLog } from '../src/main/services/bounded-log'
import { tunnelArgs, tunnelEnvironment, tunnelFailureMessage, assertPortFree } from '../src/main/services/tunnel-supervisor'
import { createServer } from 'node:net'
import { validatePrivateKey } from '../src/main/services/ssh-session'

const directories: string[] = []
async function temporary() { const path = await mkdtemp(join(tmpdir(), 'wstun-test-')); directories.push(path); return path }
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const profile = { id: 'test', name: 'Test', endpoint: 'wss://c.dijitallab.ru', port: 2022, username: 'root', certificatePath: '/tmp/test certificate.crt', tlsKeyPath: '/tmp/test key.key', sshKeyPath: '/tmp/ssh-key' }

describe('connection validation and launch', () => {
  it('matches the existing relay mapping but binds only to loopback', () => {
    expect(tunnelArgs(profile)).toEqual(['client', '--tls-verify-certificate', '--local-to-remote', 'tcp://127.0.0.1:2022:localhost:2022', profile.endpoint, '--tls-private-key', profile.tlsKeyPath, '--tls-certificate', profile.certificatePath])
  })
  it('matches legacy TLS behavior only when explicitly selected for the profile', () => {
    expect(tunnelArgs({ ...profile, verifyTls: false })).toEqual(['client', '--local-to-remote', 'tcp://127.0.0.1:2022:localhost:2022', profile.endpoint, '--tls-private-key', profile.tlsKeyPath, '--tls-certificate', profile.certificatePath])
    expect(tunnelArgs({ ...profile, verifyTls: true })).toContain('--tls-verify-certificate')
  })
  it('does not inherit proxy variables without opt-in or mutate the parent environment', () => {
    const environment = { PATH: '/bin', HOME: '/home/test', HTTP_PROXY: 'http://proxy.invalid', https_proxy: 'http://proxy.invalid', NO_PROXY: 'localhost', WSTUNNEL_HTTP_PROXY: 'http://proxy.invalid' }
    expect(tunnelEnvironment({}, environment)).toEqual({ PATH: '/bin', HOME: '/home/test', NO_COLOR: '1', RUST_LOG: 'info' })
    expect(tunnelEnvironment({ useEnvironmentProxy: false }, environment)).not.toHaveProperty('HTTP_PROXY')
    expect(tunnelEnvironment({ useEnvironmentProxy: true }, environment)).toMatchObject(environment)
    expect(environment.HTTP_PROXY).toBe('http://proxy.invalid')
  })
  it('reports actual relay failures without diagnosing an in-progress TLS handshake as a failure', () => {
    expect(tunnelFailureMessage('Caused by: Invalid status code: 400')).toContain('HTTP 400')
    expect(tunnelFailureMessage('invalid peer certificate: UnknownIssuer')).toContain('центр сертификации')
    expect(tunnelFailureMessage('CertificateExpired')).toContain('просрочен')
    expect(tunnelFailureMessage('Doing TLS handshake using SNI')).toBeNull()
  })
  it.each([0, -1, 65536, 1.5, Number.NaN])('rejects invalid port %s', port => expect(() => tunnelArgs({ ...profile, port })).toThrow())
  it('rejects insecure relay and URL credentials', () => {
    for (const endpoint of ['ws://relay.example', 'wss://u:p@relay.example', 'wss://relay.example/?token=secret']) expect(settingsSchema.safeParse({ activeProfileId: 'test', profiles: [{ ...profile, endpoint }] }).success).toBe(false)
  })
  it('rejects duplicate profiles and unknown active ids', () => {
    expect(settingsSchema.safeParse({ profiles: [profile, profile], activeProfileId: 'test' }).success).toBe(false)
    expect(settingsSchema.safeParse({ profiles: [profile], activeProfileId: 'missing' }).success).toBe(false)
  })
  it('rejects NUL and relative remote paths', () => {
    expect(() => remotePathSchema.parse('../etc')).toThrow()
    expect(() => remotePathSchema.parse('/etc/\0a')).toThrow()
    expect(remotePathSchema.parse('/tmp/a b;$(nothing)')).toContain('$(nothing)')
  })
  it('reports an occupied local port without killing its owner', async () => {
    const server = createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try { await expect(assertPortFree((server.address() as { port: number }).port)).rejects.toThrow('занят') }
    finally { await new Promise<void>(resolve => server.close(() => resolve())) }
  })
})

describe('profiles', () => {
  it('persists only selected paths atomically, with owner-only settings permissions', async () => {
    const home = await temporary()
    const path = join(home, 'app', 'settings.json')
    const store = new ProfileStore(path, home)
    await store.load()
    const settings = { theme: 'light', profiles: [{ ...profile, verifyTls: true, useEnvironmentProxy: false }], activeProfileId: 'test' }
    await store.save(settings)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(settings)
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
    const copy = store.get(); copy.profiles[0].name = 'mutated'
    expect(store.get().profiles[0].name).toBe('Test')
  })
  it('uses explicit compatibility only for the preconfigured relay, not old profiles', async () => {
    expect((await defaultSettings(await temporary())).profiles[0]).toMatchObject({ verifyTls: false, useEnvironmentProxy: false })
    const home = await temporary(); const path = join(home, 'settings.json')
    await writeFile(path, JSON.stringify({ activeProfileId: profile.id, profiles: [profile] }))
    const old = (await new ProfileStore(path, home).load()).profiles[0]
    expect((await new ProfileStore(path, home).load()).theme).toBe('light')
    expect(old).toMatchObject({ verifyTls: true, useEnvironmentProxy: false })
    expect(tunnelArgs(old)).toContain('--tls-verify-certificate')
  })
  it('validates and round-trips explicit TLS and proxy choices', async () => {
    const home = await temporary(); const path = join(home, 'settings.json')
    const store = new ProfileStore(path, home); await store.load()
    const settings = { theme: 'light', activeProfileId: profile.id, profiles: [{ ...profile, verifyTls: false, useEnvironmentProxy: true }] }
    await store.save(settings)
    expect(await new ProfileStore(path, home).load()).toEqual(settings)
    expect(settingsSchema.safeParse({ ...settings, profiles: [{ ...profile, verifyTls: 'false' }] }).success).toBe(false)
  })
  it('never invents an SSH path on a clean machine', async () => { expect((await defaultSettings(await temporary())).profiles[0].sshKeyPath).toBe('') })
  it('does not silently discard corrupt settings', async () => {
    const home = await temporary(); const path = join(home, 'settings.json'); await writeFile(path, '{broken')
    await expect(new ProfileStore(path, home).load()).rejects.toThrow('настройки')
  })
})

describe('log bounds and key validation', () => {
  it('redacts key paths, strips terminal escapes and caps the ring', () => {
    const log = new BoundedLog(() => {}); log.setRedactions(['/home/secret/id_key'])
    log.add('app', 'warn', '\u001b[31m/home/secret/id_key\u001b[0m')
    expect(log.get()[0].text).toBe('[файл ключа]')
    for (let i = 0; i < 700; i++) log.add('tunnel', 'info', 'x'.repeat(5000))
    expect(log.get()).toHaveLength(500); expect(log.get()[0].text).toHaveLength(4000)
  })
  it('distinguishes encrypted keys without using real credentials', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const key = Buffer.from(privateKey.export({ type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'test-only' }))
    expect(validatePrivateKey(key)).toBe('encrypted')
    expect(validatePrivateKey(key, 'test-only')).toBe('valid')
    expect(() => validatePrivateKey(key, 'wrong')).toThrow('расшифровать')
    expect(() => validatePrivateKey(Buffer.from('not a private key'))).toThrow('повреждён')
  })
})
