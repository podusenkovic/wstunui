import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, stat, rename, unlink, link } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { Transform, type Readable, type Writable } from 'node:stream'
import { basename, posix } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { SFTPWrapper, Stats } from 'ssh2'
import type { DirectoryListing, RemoteEntry, Transfer } from '../../shared/contracts'
import { remotePathSchema } from '../../shared/schemas'

export function sftpStat(sftp: SFTPWrapper, path: string, follow = true): Promise<Stats> { return new Promise((resolve, reject) => (follow ? sftp.stat.bind(sftp) : sftp.lstat.bind(sftp))(path, (e, value) => e ? reject(e) : resolve(value))) }
function remoteRename(sftp: SFTPWrapper, from: string, to: string, overwrite: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (error?: Error | null) => error ? reject(new Error(overwrite ? 'SFTP-сервер не поддерживает безопасную замену файла. Загрузите под другим именем.' : 'Не удалось завершить загрузку. Возможно, файл уже существует.')) : resolve()
    try {
      if (overwrite) sftp.ext_openssh_rename(from, to, done)
      else sftp.rename(from, to, done)
    } catch { done(new Error('rename unsupported')) }
  })
}
export async function listDirectory(sftp: SFTPWrapper, path: string): Promise<DirectoryListing> {
  remotePathSchema.parse(path)
  const canonical = await new Promise<string>((resolve, reject) => sftp.realpath(path, (e, value) => e ? reject(new Error('Не удалось открыть каталог. Проверьте путь и права.')) : resolve(value)))
  remotePathSchema.parse(canonical)
  const files = await new Promise<import('ssh2').FileEntryWithStats[]>((resolve, reject) => sftp.readdir(canonical, (e, values) => e ? reject(new Error('Не удалось прочитать каталог')) : resolve(values)))
  if (files.length > 15000) throw new Error('В каталоге больше 15 000 объектов. Откройте более точный путь.')
  return {
    path: canonical,
    entries: files.filter(file => file.filename !== '.' && file.filename !== '..' && !file.filename.includes('/')).map((file): RemoteEntry => ({
      name: file.filename, path: posix.join(canonical, file.filename),
      kind: file.attrs.isDirectory() ? 'directory' : file.attrs.isFile() ? 'file' : file.attrs.isSymbolicLink() ? 'symlink' : 'other',
      size: file.attrs.size, modified: file.attrs.mtime * 1000, mode: file.attrs.mode,
    })).sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name)),
  }
}
interface Active { controller: AbortController; finished: Promise<void>; transfer: Transfer }
export class TransferService {
  private active = new Map<string, Active>()
  private history: Transfer[] = []
  constructor(private emit: (transfer: Transfer) => void) {}
  get(): Transfer[] { return structuredClone(this.history) }
  async download(sftp: SFTPWrapper, remote: string, local: string, overwrite: boolean): Promise<void> {
    remotePathSchema.parse(remote)
    const info = await sftpStat(sftp, remote)
    if (!info.isFile()) throw new Error('Для скачивания выберите обычный файл')
    if (!overwrite) {
      try { await lstat(local); throw new Error('Локальный файл уже существует') }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    }
    const partial = `${local}.wstun-${randomUUID()}.part`
    await this.run({ name: posix.basename(remote), direction: 'download', size: info.size },
      () => [sftp.createReadStream(remote), createWriteStream(partial, { flags: 'wx', mode: 0o600 })],
      async signal => {
        if (signal.aborted) throw new Error('cancelled')
        if (overwrite) await rename(partial, local)
        else { await link(partial, local); await unlink(partial) }
      },
      async () => { await unlink(partial).catch(() => {}) })
  }
  async upload(sftp: SFTPWrapper, local: string, directory: string, overwrite: boolean): Promise<void> {
    remotePathSchema.parse(directory)
    const name = basename(local)
    if (!name || /[\0\r\n]/.test(name)) throw new Error('Имя файла не поддерживается')
    const info = await stat(local)
    if (!info.isFile()) throw new Error('Можно загрузить только обычный файл')
    const destination = posix.join(directory, name)
    const partial = posix.join(directory, `.wstun-${randomUUID()}.part`)
    await this.run({ name, direction: 'upload', size: info.size },
      () => [createReadStream(local), sftp.createWriteStream(partial, { flags: 'wx', mode: 0o600 })],
      async signal => { if (signal.aborted) throw new Error('cancelled'); await remoteRename(sftp, partial, destination, overwrite) },
      async () => { await new Promise<void>(resolve => sftp.unlink(partial, () => resolve())).catch(() => {}) })
  }
  private async run(info: Pick<Transfer, 'name' | 'direction' | 'size'>, streams: () => [Readable, Writable], commit: (signal: AbortSignal) => Promise<void>, cleanup: () => Promise<void>): Promise<void> {
    if (this.active.size >= 3) throw new Error('Дождитесь завершения текущих передач (не более трёх одновременно)')
    const transfer: Transfer = { ...info, id: randomUUID(), bytes: 0, status: 'active' }
    const controller = new AbortController()
    this.history = [...this.history.slice(-49), transfer]
    let finish!: () => void
    const finished = new Promise<void>(resolve => { finish = resolve })
    this.active.set(transfer.id, { controller, finished, transfer })
    this.emit({ ...transfer })
    let lastProgress = 0
    try {
      const [input, output] = streams()
      const meter = new Transform({ transform: (chunk: Buffer, _encoding, callback) => {
        transfer.bytes += chunk.length
        if (Date.now() - lastProgress > 100) { lastProgress = Date.now(); this.emit({ ...transfer }) }
        callback(null, chunk)
      } })
      await pipeline(input, meter, output, { signal: controller.signal })
      await commit(controller.signal)
      transfer.status = 'done'
    } catch {
      transfer.status = controller.signal.aborted ? 'cancelled' : 'error'
      if (transfer.status === 'error') transfer.error = 'Передача не завершена. Проверьте свободное место, права и поддержку безопасной перезаписи.'
      await Promise.race([cleanup(), new Promise(resolve => setTimeout(resolve, 1500))])
    } finally {
      this.active.delete(transfer.id)
      this.emit({ ...transfer })
      finish()
    }
  }
  cancel(id: string): void { this.active.get(id)?.controller.abort() }
  async cancelAll(): Promise<void> {
    const items = [...this.active.values()]
    for (const item of items) item.controller.abort()
    await Promise.race([Promise.all(items.map(item => item.finished)), new Promise(resolve => setTimeout(resolve, 2000))])
  }
}
