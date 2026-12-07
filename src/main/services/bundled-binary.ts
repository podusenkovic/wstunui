import { createHash } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import manifest from '../../../resources/wstunnel-manifest.json'
export async function resolveBinary(resourceRoot: string, platform = process.platform, arch = process.arch): Promise<string> {
  const name = platform === 'win32' ? 'wstunnel.exe' : 'wstunnel'
  const path = join(resourceRoot, name)
  try {
    const integrity = JSON.parse(await readFile(join(resourceRoot, 'integrity.json'), 'utf8'))
    const target = `${({ darwin: 'mac', win32: 'win', linux: 'linux' } as Record<string, string>)[platform]}-${arch}`
    const spec = (manifest.targets as Record<string, { sha256: string }>)[target]
    if (!spec || integrity.version !== manifest.version || integrity.archiveSha256 !== spec.sha256) throw new Error('version')
    const digest = createHash('sha256').update(await readFile(path)).digest('hex')
    if (digest !== integrity.binarySha256) throw new Error('checksum')
    await access(path, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return path
  } catch { throw new Error('Бинарник wstunnel отсутствует или повреждён. Выполните npm run prepare:tunnel и пересоберите приложение.') }
}
