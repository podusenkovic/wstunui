import { createHash } from 'node:crypto'
import { readFile, mkdir, mkdtemp, writeFile, chmod, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { x as extract } from 'tar'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await readFile(join(root, 'resources/wstunnel-manifest.json'), 'utf8'))
const option = name => process.argv.find(arg => arg.startsWith(`--${name}=`))?.split('=')[1]
const platform = option('platform') ?? process.platform
const arch = option('arch') ?? process.arch
const osName = { darwin: 'mac', win32: 'win', linux: 'linux' }[platform]
const target = `${osName}-${arch}`
const spec = manifest.targets[target]
if (!spec) throw new Error(`Unsupported target: ${platform}/${arch}`)
const output = join(root, 'resources/bin', target)
const executable = platform === 'win32' ? 'wstunnel.exe' : 'wstunnel'
const hash = buffer => createHash('sha256').update(buffer).digest('hex')
try {
  const existing = JSON.parse(await readFile(join(output, 'integrity.json'), 'utf8'))
  const bytes = await readFile(join(output, executable))
  if (existing.version === manifest.version && existing.archiveSha256 === spec.sha256 && hash(bytes) === existing.binarySha256) {
    console.log(`wstunnel ${manifest.version} ready: ${target}`)
    process.exit(0)
  }
} catch { /* clean download below */ }
const downloadDirectory = await mkdtemp(join(tmpdir(), 'wstun-download-'))
const extractionDirectory = await mkdtemp(join(tmpdir(), 'wstun-extract-'))
const url = `https://github.com/${manifest.repository}/releases/download/v${manifest.version}/${spec.asset}`
console.log(`Downloading ${spec.asset}`)
const response = await fetch(url, { signal: AbortSignal.timeout(120000) })
if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`)
const archive = Buffer.from(await response.arrayBuffer())
if (archive.length > 32 * 1024 * 1024) throw new Error('Archive exceeds size limit')
if (hash(archive) !== spec.sha256) throw new Error('Archive SHA-256 does not match pinned release')
const archivePath = join(downloadDirectory, spec.asset)
await writeFile(archivePath, archive, { flag: 'wx' })
let found = 0
await extract({
  file: archivePath, cwd: extractionDirectory, strict: true,
  filter: (name, entry) => {
    const selected = name === executable || name === `./${executable}`
    if (!selected) return false
    if (entry.type !== 'File' || entry.size > 64 * 1024 * 1024) throw new Error('Unexpected executable entry')
    if (++found !== 1) throw new Error('Duplicate executable')
    return true
  },
})
if (found !== 1) throw new Error('Executable missing from archive')
const extracted = join(extractionDirectory, executable)
const binarySha256 = hash(await readFile(extracted))
await mkdir(output, { recursive: true })
await copyFile(extracted, join(output, executable))
if (platform !== 'win32') await chmod(join(output, executable), 0o755)
await writeFile(join(output, 'integrity.json'), JSON.stringify({ version: manifest.version, archiveSha256: spec.sha256, binarySha256 }, null, 2))
console.log(`Verified and prepared ${target}. Archive retained in ${downloadDirectory}`)
