import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtemp, writeFile, readFile, rm, readdir, rename, link, unlink } from 'node:fs/promises'
import { createReadStream, createWriteStream, stat as fsStat } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SFTPWrapper } from 'ssh2'
import { TransferService, listDirectory } from '../src/main/services/transfer-service'
import type { Transfer } from '../src/shared/contracts'

const directories: string[] = []
async function temporary() { const directory = await mkdtemp(join(tmpdir(), 'wstun-transfer-test-')); directories.push(directory); return directory }
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })
function filesystemSftp(remote: string) {
  const local = (path: string) => join(remote, path.replace(/^\/+/, ''))
  return {
    stat: (path: string, callback: (...args: unknown[]) => void) => fsStat(local(path), callback),
    createReadStream: (path: string) => createReadStream(local(path)),
    createWriteStream: (path: string, options: object) => createWriteStream(local(path), options),
    rename: (from: string, to: string, callback: (error?: unknown) => void) => { void link(local(from), local(to)).then(() => unlink(local(from))).then(() => callback(), callback) },
    ext_openssh_rename: (from: string, to: string, callback: (error?: unknown) => void) => { void rename(local(from), local(to)).then(() => callback(), callback) },
    unlink: (path: string, callback: (error?: unknown) => void) => { void unlink(local(path)).then(() => callback(), callback) },
  } as unknown as SFTPWrapper
}

describe('streamed SFTP transfers', () => {
  it('downloads using a temporary file, then publishes it', async () => {
    const remote = await temporary(); const local = await temporary(); const bytes = Buffer.alloc(300000, 42)
    await writeFile(join(remote, 'source.bin'), bytes)
    const events: Transfer[] = []; const service = new TransferService(value => events.push(value))
    await service.download(filesystemSftp(remote), '/source.bin', join(local, 'target.bin'), false)
    expect(await readFile(join(local, 'target.bin'))).toEqual(bytes)
    expect(events.at(-1)).toMatchObject({ status: 'done', bytes: bytes.length, direction: 'download' })
    expect(await readdir(local)).toEqual(['target.bin'])
  })
  it('does not overwrite a local file without confirmation', async () => {
    const remote = await temporary(); const local = await temporary()
    await writeFile(join(remote, 'source'), 'new'); await writeFile(join(local, 'target'), 'old')
    const service = new TransferService(() => {})
    await expect(service.download(filesystemSftp(remote), '/source', join(local, 'target'), false)).rejects.toThrow('существует')
    expect(await readFile(join(local, 'target'), 'utf8')).toBe('old')
  })
  it('uploads to a private partial file and renames after the stream finishes', async () => {
    const remote = await temporary(); const local = await temporary(); const source = join(local, 'file with spaces;$.bin')
    await writeFile(source, Buffer.alloc(900000, 123))
    const service = new TransferService(() => {})
    await service.upload(filesystemSftp(remote), source, '/', false)
    expect(await readFile(join(remote, 'file with spaces;$.bin'))).toEqual(await readFile(source))
    expect(service.get().at(-1)).toMatchObject({ status: 'done', bytes: 900000 })
    expect(await readdir(remote)).toEqual(['file with spaces;$.bin'])
  })
  it('refuses unsafe server-side overwrite fallback and preserves the old file', async () => {
    const remote = await temporary(); const local = await temporary()
    await writeFile(join(remote, 'file'), 'old'); await writeFile(join(local, 'file'), 'new')
    const sftp = filesystemSftp(remote)
    sftp.ext_openssh_rename = () => { throw new Error('unsupported') }
    const service = new TransferService(() => {})
    await service.upload(sftp, join(local, 'file'), '/', true)
    expect(service.get().at(-1)?.status).toBe('error')
    expect(await readFile(join(remote, 'file'), 'utf8')).toBe('old')
    expect(await readdir(remote)).toEqual(['file'])
  })
  it('cancels an active download, removes the partial and preserves destination', async () => {
    const remote = await temporary(); const local = await temporary()
    await writeFile(join(remote, 'large'), Buffer.alloc(4 * 1024 * 1024, 7)); await writeFile(join(local, 'target'), 'keep')
    let cancelled = false
    const service = new TransferService(value => { if (value.bytes > 0 && !cancelled) { cancelled = true; service.cancel(value.id) } })
    await service.download(filesystemSftp(remote), '/large', join(local, 'target'), true)
    expect(service.get().at(-1)?.status).toBe('cancelled')
    expect(await readFile(join(local, 'target'), 'utf8')).toBe('keep')
    expect(await readdir(local)).toEqual(['target'])
  })
  it('preserves local destination created after the initial existence check', async () => {
    const remote = await temporary(); const local = await temporary(); const destination = join(local, 'target')
    await writeFile(join(remote, 'source'), 'new data')
    let inserted = false
    const service = new TransferService(value => { if (!inserted && value.status === 'active') { inserted = true } })
    const sftp = filesystemSftp(remote)
    const original = sftp.createReadStream.bind(sftp)
    sftp.createReadStream = ((path: string) => {
      const stream = original(path)
      stream.pause()
      void writeFile(destination, 'created concurrently').then(() => stream.resume())
      return stream
    }) as SFTPWrapper['createReadStream']
    await service.download(sftp, '/source', destination, false)
    expect(await readFile(destination, 'utf8')).toBe('created concurrently')
    expect(service.get().at(-1)?.status).toBe('error')
  })
})

describe('remote listings', () => {
  it('uses SFTP operations, excludes dot entries and sorts directories first', async () => {
    const attrs = (directory: boolean) => ({ isDirectory: () => directory, isFile: () => !directory, isSymbolicLink: () => false, size: 12, mtime: 10, mode: 0o644 })
    const sftp = {
      realpath: (path: string, callback: (error: null, value: string) => void) => callback(null, path),
      readdir: (_path: string, callback: (error: null, values: unknown[]) => void) => callback(null, [
        { filename: 'z.txt', attrs: attrs(false) }, { filename: 'etc', attrs: attrs(true) }, { filename: '.', attrs: attrs(true) }, { filename: 'a;$(test)', attrs: attrs(false) },
      ]),
    } as unknown as SFTPWrapper
    const result = await listDirectory(sftp, '/')
    expect(result.entries.map(entry => entry.name)).toEqual(['etc', 'a;$(test)', 'z.txt'])
    expect(result.entries[1].path).toBe('/a;$(test)')
  })
})
