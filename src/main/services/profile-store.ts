import { mkdir, readFile, rename, writeFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { settingsSchema } from '../../shared/schemas'
import type { Settings } from '../../shared/contracts'

export async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' })
  await rename(temporary, path)
}
async function exists(path: string): Promise<boolean> { try { return (await stat(path)).isFile() } catch { return false } }
export async function defaultSettings(home: string): Promise<Settings> {
  const bundle = join(home, 'wstunnel')
  return {
    activeProfileId: 'default', theme: 'light',
    profiles: [{
      // This preconfigured relay uses the internal testca CA; match the approved legacy script.
      // Newly added profiles keep TLS verification enabled, as do older profiles without this flag.
      id: 'default', name: 'Основное подключение', endpoint: 'wss://c.dijitallab.ru', verifyTls: false, useEnvironmentProxy: false, port: 0, username: 'root',
      certificatePath: await exists(join(bundle, 'test-ecc.crt')) ? join(bundle, 'test-ecc.crt') : '',
      tlsKeyPath: await exists(join(bundle, 'test-ecc.key')) ? join(bundle, 'test-ecc.key') : '',
      sshKeyPath: await exists(join(home, '.ssh', 'id_ed25519_gdc')) ? join(home, '.ssh', 'id_ed25519_gdc') : '',
    }],
  }
}
export class ProfileStore {
  private settings!: Settings
  private writing: Promise<unknown> = Promise.resolve()
  constructor(private path: string, private home: string) {}
  async load(): Promise<Settings> {
    try { this.settings = settingsSchema.parse(JSON.parse(await readFile(this.path, 'utf8'))) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Не удалось прочитать настройки. Проверьте settings.json в папке приложения.')
      this.settings = await defaultSettings(this.home)
    }
    return this.get()
  }
  get(): Settings { return structuredClone(this.settings) }
  save(value: unknown): Promise<Settings> { return this.update(() => settingsSchema.parse(value)) }
  update(change: (current: Settings) => Settings): Promise<Settings> {
    const result = this.writing.then(async () => {
      const next = settingsSchema.parse(change(this.get()))
      await atomicJson(this.path, next)
      this.settings = next
      return this.get()
    })
    this.writing = result.catch(() => {})
    return result
  }
}
