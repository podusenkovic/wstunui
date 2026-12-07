import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { CredentialStore, credentialIdentity, type SecretCrypto } from '../src/main/services/credential-store'
import { passwordUpdateSchema, saveSettingsSchema } from '../src/shared/schemas'
import type { Profile } from '../src/shared/contracts'

let root: string
let path: string
let store: CredentialStore
let crypto: SecretCrypto
const profile: Profile = { id: 'test', name: 'Test', endpoint: 'wss://relay.example', port: 2022, username: 'root', certificatePath: '', tlsKeyPath: '', sshKeyPath: '' }
const password = 'synthetic-vault-password'
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wstun-credentials-test-')); path = join(root, 'credentials.json')
  const key = randomBytes(32)
  crypto = {
    available: vi.fn(async () => true),
    encrypt: vi.fn(async value => {
      const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv)
      const bytes = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), bytes])
    }),
    decrypt: vi.fn(async value => {
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12)); cipher.setAuthTag(value.subarray(12, 28))
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString('utf8')
    }),
  }
  store = new CredentialStore(path, crypto); await store.load()
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })
async function set(remember = false, value = password) { await store.reconcile([profile], [{ profileId: profile.id, action: 'set', password: value, remember }]) }

describe('main-only credentials', () => {
  it('keeps passwords session-only by default and returns metadata, not plaintext', async () => {
    await set()
    expect(await store.get(profile)).toBe(password)
    expect(store.snapshot([profile]).byProfile.test).toEqual({ hasPassword: true, storage: 'session' })
    expect(JSON.stringify(store.snapshot([profile]))).not.toContain(password)
    expect(await readFile(path, 'utf8')).not.toContain(password)
    const restarted = new CredentialStore(path, crypto); await restarted.load()
    expect(await restarted.get(profile)).toBeUndefined()
  })
  it('round-trips encrypted passwords with owner-only file permissions', async () => {
    await set(true)
    expect(crypto.encrypt).toHaveBeenCalledWith(password)
    expect(await readFile(path, 'utf8')).not.toContain(password)
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
    const restarted = new CredentialStore(path, crypto); await restarted.load()
    expect(crypto.decrypt).not.toHaveBeenCalled()
    expect(await restarted.get(profile)).toBe(password)
    expect(restarted.snapshot([profile]).byProfile.test).toEqual({ hasPassword: true, storage: 'saved' })
  })
  it('leaves an unchanged password intact and supports explicit deletion', async () => {
    await set(true)
    await store.reconcile([profile], [])
    await store.reconcile([profile], [{ profileId: 'test', action: 'keep', remember: true }])
    expect(await store.get(profile)).toBe(password)
    await store.reconcile([profile], [{ profileId: 'test', action: 'clear' }])
    expect(await store.get(profile)).toBeUndefined()
    expect(JSON.parse(await readFile(path, 'utf8')).entries).toEqual({})
  })
  it('changes an existing password between session and saved storage without exposing it', async () => {
    await set()
    await store.reconcile([profile], [{ profileId: 'test', action: 'keep', remember: true }])
    expect(store.snapshot([profile]).byProfile.test.storage).toBe('saved')
    await store.reconcile([profile], [{ profileId: 'test', action: 'keep', remember: false }])
    expect(store.snapshot([profile]).byProfile.test.storage).toBe('session')
    expect(await store.get(profile)).toBe(password)
    expect(JSON.parse(await readFile(path, 'utf8')).entries).toEqual({})
  })
  it.each([{ username: 'other' }, { endpoint: 'wss://another.example' }, { id: 'other' }])('never reuses a password for another identity %j', async patch => {
    await set(true)
    const changed = { ...profile, ...patch }
    expect(await store.get(changed)).toBeUndefined()
    await store.reconcile([changed], [])
    expect(JSON.parse(await readFile(path, 'utf8')).entries).toEqual({})
  })
  it('normalizes equivalent relay URLs, but not username, path or endpoint', () => {
    expect(credentialIdentity(profile)).toBe(credentialIdentity({ ...profile, endpoint: 'wss://RELAY.example:443/' }))
    expect(credentialIdentity(profile)).not.toBe(credentialIdentity({ ...profile, endpoint: 'wss://relay.example/other' }))
  })
  it('removes credentials for deleted profiles', async () => {
    await set(true); await store.reconcile([], [])
    expect(await store.get(profile)).toBeUndefined()
    expect(JSON.parse(await readFile(path, 'utf8')).entries).toEqual({})
  })
  it('uses session-only storage when a secure backend is unavailable', async () => {
    vi.mocked(crypto.available).mockResolvedValue(false)
    store = new CredentialStore(path, crypto); await store.load(); await set(true)
    expect(store.snapshot([profile])).toMatchObject({ canPersist: false, byProfile: { test: { storage: 'session' } }, notice: expect.stringContaining('до выхода') })
    expect(crypto.encrypt).not.toHaveBeenCalled()
    expect(await store.get(profile)).toBe(password)
    expect(JSON.parse(await readFile(path, 'utf8')).entries).toEqual({})
  })
  it('preserves ciphertext on a decryption failure and permits explicit replacement', async () => {
    await set(true)
    const before = await readFile(path, 'utf8')
    vi.mocked(crypto.decrypt).mockRejectedValue(new Error('synthetic decryption error'))
    await expect(store.get(profile)).rejects.toThrow('расшифровать')
    expect(await readFile(path, 'utf8')).toBe(before)
    expect(store.snapshot([profile]).byProfile.test.error).toContain('Введите его заново')
    await set(true, 'synthetic-replacement')
    vi.mocked(crypto.decrypt).mockRestore()
    expect(store.snapshot([profile]).byProfile.test.error).toBeUndefined()
    expect(await readFile(path, 'utf8')).not.toBe(before)
  })
  it('does not lose an old ciphertext if encryption fails, and reports the new password as session-only', async () => {
    await set(true)
    const before = await readFile(path, 'utf8')
    vi.mocked(crypto.encrypt).mockRejectedValue(new Error('synthetic encryption failure'))
    await set(true, 'synthetic-session-replacement')
    expect(await readFile(path, 'utf8')).toBe(before)
    expect(await store.get(profile)).toBe('synthetic-session-replacement')
    expect(store.snapshot([profile])).toMatchObject({ byProfile: { test: { storage: 'session' } }, notice: expect.stringContaining('предыдущий пароль') })
  })
  it('preserves a corrupt vault while still allowing a new session password', async () => {
    await writeFile(path, '{corrupt vault')
    store = new CredentialStore(path, crypto); await store.load(); await set(true)
    expect(store.snapshot([profile]).canPersist).toBe(false)
    expect(await store.get(profile)).toBe(password)
    expect(await readFile(path, 'utf8')).toBe('{corrupt vault')
    expect(store.snapshot([profile]).notice).toContain('Файл сохранён')
  })
  it('rejects unknown and duplicate password mutations', async () => {
    await expect(store.reconcile([profile], [{ profileId: 'unknown', action: 'clear' }])).rejects.toThrow('изменение')
    await expect(store.reconcile([profile], [{ profileId: 'test', action: 'clear' }, { profileId: 'test', action: 'clear' }])).rejects.toThrow('изменение')
  })
  it('validates length, intent and prevents secrets in Profile', () => {
    expect(passwordUpdateSchema.safeParse({ profileId: 'test', action: 'set', password: '', remember: true }).success).toBe(false)
    expect(passwordUpdateSchema.safeParse({ profileId: 'test', action: 'set', password: 'a'.repeat(1025), remember: true }).success).toBe(false)
    expect(passwordUpdateSchema.safeParse({ profileId: 'test', action: 'keep', password, remember: true }).success).toBe(false)
    expect(saveSettingsSchema.safeParse({ settings: { profiles: [{ ...profile, password }], activeProfileId: 'test' } }).success).toBe(false)
  })
})
