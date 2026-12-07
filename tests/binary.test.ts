import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import manifest from '../resources/wstunnel-manifest.json'
import { resolveBinary } from '../src/main/services/bundled-binary'
const paths: string[] = []
afterEach(async () => { await Promise.all(paths.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
describe('bundled executable integrity', () => {
  it('checks the selected platform version and binary digest without executing it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wstun-integrity-test-')); paths.push(root)
    const binary = Buffer.from('test-only not an executable')
    const path = join(root, 'wstunnel')
    await writeFile(path, binary); await chmod(path, 0o755)
    await writeFile(join(root, 'integrity.json'), JSON.stringify({ version: manifest.version, archiveSha256: manifest.targets['mac-arm64'].sha256, binarySha256: createHash('sha256').update(binary).digest('hex') }))
    expect(await resolveBinary(root, 'darwin', 'arm64')).toBe(path)
    await writeFile(path, 'modified binary')
    await expect(resolveBinary(root, 'darwin', 'arm64')).rejects.toThrow('повреждён')
  })
  it('refuses missing binaries and unsupported targets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wstun-integrity-test-')); paths.push(root)
    await expect(resolveBinary(root, 'freebsd' as NodeJS.Platform, 'x64')).rejects.toThrow('отсутствует')
  })
})
