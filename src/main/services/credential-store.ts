import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { atomicJson } from './profile-store'
import type { CredentialsSnapshot, PasswordUpdate, Profile } from '../../shared/contracts'

export interface SecretCrypto {
  available(): Promise<boolean>
  encrypt(value: string): Promise<Buffer>
  decrypt(value: Buffer): Promise<string>
}
export const sessionOnlyCrypto: SecretCrypto = {
  available: async () => false,
  encrypt: async () => { throw new Error('Защищённое хранилище недоступно') },
  decrypt: async () => { throw new Error('Защищённое хранилище недоступно') },
}
interface Entry { identity: string; value?: string; encrypted?: string; error?: string }
const diskSchema = z.object({ version: z.literal(1), entries: z.record(z.string(), z.object({ identity: z.string(), encrypted: z.string().max(32768) }).strict()) }).strict()
export function credentialIdentity(profile: Profile): string {
  const endpoint = new URL(profile.endpoint)
  return JSON.stringify([endpoint.href.replace(/\/$/, ''), profile.username])
}

// No plaintext leaves main. Persistent entries are decrypted only when needed for login.
export class CredentialStore {
  private entries = new Map<string, Entry>()
  private canPersist = false
  private loadError: string | undefined
  private notice: string | undefined
  constructor(private path: string, private crypto: SecretCrypto = sessionOnlyCrypto) {}
  async load(): Promise<void> {
    this.canPersist = await this.crypto.available().catch(() => false)
    try {
      const disk = diskSchema.parse(JSON.parse(await readFile(this.path, 'utf8')))
      for (const [id, entry] of Object.entries(disk.entries)) this.entries.set(id, entry)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.loadError = 'Не удалось прочитать хранилище паролей. Файл сохранён без изменений; новые пароли доступны только до выхода из приложения.'
        this.canPersist = false
      }
    }
  }
  snapshot(profiles: Profile[]): CredentialsSnapshot {
    const byProfile = Object.fromEntries(profiles.map(profile => {
      const entry = this.match(profile)
      return [profile.id, { hasPassword: Boolean(entry?.value || entry?.encrypted), storage: entry?.value ? 'session' : entry?.encrypted ? 'saved' : 'none', ...(entry?.error ? { error: entry.error } : {}) }]
    })) as CredentialsSnapshot['byProfile']
    return { canPersist: this.canPersist, byProfile, notice: this.loadError ?? this.notice }
  }
  private match(profile: Profile): Entry | undefined {
    const entry = this.entries.get(profile.id)
    return entry?.identity === credentialIdentity(profile) ? entry : undefined
  }
  async get(profile: Profile): Promise<string | undefined> {
    const entry = this.match(profile)
    if (!entry) return undefined
    if (entry.value !== undefined) return entry.value
    if (!entry.encrypted) return undefined
    try {
      if (!this.canPersist) throw new Error('Unavailable')
      const value = await this.crypto.decrypt(Buffer.from(entry.encrypted, 'base64'))
      delete entry.error
      return value
    } catch {
      entry.error = 'Сохранённый пароль не удалось расшифровать. Введите его заново или используйте SSH-ключ.'
      throw new Error(entry.error)
    }
  }
  async reconcile(profiles: Profile[], updates: PasswordUpdate[]): Promise<void> {
    if (new Set(updates.map(item => item.profileId)).size !== updates.length || updates.some(item => !profiles.some(profile => profile.id === item.profileId))) throw new Error('Некорректное изменение пароля')
    const next = new Map<string, Entry>()
    for (const profile of profiles) {
      const entry = this.match(profile)
      if (entry) next.set(profile.id, { ...entry })
    }
    this.notice = undefined
    for (const update of updates) {
      const profile = profiles.find(item => item.id === update.profileId)!
      if (update.action === 'clear') { next.delete(profile.id); continue }
      const current = next.get(profile.id)
      if (update.action === 'keep' && (!current || (current.value === undefined && Boolean(current.encrypted) === update.remember) || (!current.encrypted && !update.remember))) continue
      const value = update.action === 'set' ? update.password : await this.get(profile)
      if (!value) continue
      const entry: Entry = { identity: credentialIdentity(profile), value }
      if (update.remember) {
        try {
          if (!this.canPersist) throw new Error('Unavailable')
          entry.encrypted = (await this.crypto.encrypt(value)).toString('base64')
          delete entry.value
        } catch {
          // Keep a previous ciphertext on an encryption failure; session value takes precedence.
          if (current?.encrypted) entry.encrypted = current.encrypted
          this.notice = current?.encrypted
            ? 'Новый пароль доступен до выхода из приложения. Защищённое сохранение не удалось; на диске оставлен предыдущий пароль.'
            : 'Пароль доступен только до выхода из приложения: защищённое сохранение недоступно.'
        }
      }
      next.set(profile.id, entry)
    }
    const disk = { version: 1, entries: Object.fromEntries([...next].filter(([, value]) => value.encrypted).map(([id, value]) => [id, { identity: value.identity, encrypted: value.encrypted! }])) }
    // Never overwrite a corrupt vault. Session credentials remain usable for recovery.
    if (!this.loadError) await atomicJson(this.path, disk)
    this.entries = next
  }
}
