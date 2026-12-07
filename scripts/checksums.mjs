import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const installer = /\.(dmg|zip|exe|AppImage|deb)$/
export async function writeChecksums(directory, recursive = false) {
  const root = resolve(directory)
  const files = []
  async function collect(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name)
      if (entry.isFile() && installer.test(entry.name)) files.push(full)
      else if (entry.isDirectory() && recursive) await collect(full)
    }
  }
  await collect(root)
  if (!files.length) throw new Error('No installers found; refusing an empty checksum manifest')
  const names = files.map(file => basename(file))
  if (new Set(names).size !== names.length) throw new Error('Installer names collide across artifacts')
  const lines = []
  for (const file of files.sort((a, b) => basename(a) < basename(b) ? -1 : basename(a) > basename(b) ? 1 : 0)) {
    if (/[\r\n\\]/.test(basename(file))) throw new Error('Unsupported installer filename')
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    lines.push(`${hash.digest('hex')}  ${basename(file)}`)
  }
  await writeFile(join(root, 'SHA256SUMS'), `${lines.join('\n')}\n`)
  return lines
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const lines = await writeChecksums(process.argv[2] ?? 'release', process.argv.includes('--recursive'))
  console.log(`SHA256SUMS: ${lines.length} installers`)
}
