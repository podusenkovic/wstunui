import { _electron } from 'playwright-core'
import { mkdir, writeFile, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'

const port = Number(process.argv[2])
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Pass a device port in 1..65535')
if (process.argv.some(value => value.startsWith('--trust'))) throw new Error('Host-key pinning is no longer used; remove --trust')
const legacy = process.argv.includes('--legacy')
const persist = process.argv.includes('--persist')
const output = resolve('artifacts')
await mkdir(output, { recursive: true })
const executablePath = resolve('release/mac-arm64/Wstun UI.app/Contents/MacOS/Wstun UI')
const userData = persist ? null : await mkdtemp(join(tmpdir(), 'wstun-live-check-'))
const app = await _electron.launch({ executablePath, args: userData ? [`--user-data-dir=${userData}`] : [], timeout: 30000 })
let page
let result = { port, result: 'not-started', verifyTls: !legacy, persistentSettings: persist, remoteWrites: false, commandsSent: false }
try {
  page = await app.firstWindow()
  await page.locator('.profile-select strong').waitFor()
  await page.waitForFunction(async () => {
    const snapshot = await window.desktop.snapshot()
    return snapshot.connection.phase === 'idle' || snapshot.connection.phase === 'error'
  })
  const config = await page.evaluate(() => window.desktop.snapshot())
  const profile = config.settings.profiles.find(item => item.id === config.settings.activeProfileId)
  if (!profile) throw new Error('No active profile')
  if (persist && new URL(profile.endpoint).hostname !== 'c.dijitallab.ru') throw new Error('Refusing to reconfigure an unrelated saved relay profile')
  await page.getByRole('button', { name: 'Открыть настройки профиля' }).click()
  await page.getByRole('checkbox', { name: 'Проверять TLS-сертификат relay' }).setChecked(!legacy)
  await page.getByRole('checkbox', { name: 'Использовать HTTP proxy из окружения' }).uncheck()
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await page.getByRole('dialog', { name: 'Настройки подключения' }).waitFor({ state: 'hidden' })
  await page.getByRole('textbox', { name: 'Локальный порт', exact: true }).fill(String(port))
  await page.getByRole('button', { name: 'Подключиться', exact: true }).click()
  const end = Date.now() + 145000
  let lastPhase = ''
  while (Date.now() < end) {
    const snapshot = await page.evaluate(() => window.desktop.snapshot())
    const phase = snapshot.connection.phase
    if (phase !== lastPhase) { console.log(`State: ${phase} — ${snapshot.connection.message}`); lastPhase = phase }
    if (snapshot.prompt?.kind === 'passphrase') { result = { ...result, result: 'passphrase-required', keyName: snapshot.prompt.keyName }; break }
    if (phase === 'error') { result = { ...result, result: 'connection-error', connection: snapshot.connection, logs: snapshot.logs.slice(-30) }; break }
    if (phase === 'connected' && snapshot.connection.shell !== 'idle' && snapshot.connection.sftp !== 'idle') {
      result = { ...result, result: 'connected', connection: snapshot.connection }
      if (snapshot.connection.sftp === 'ready') {
        await page.getByRole('tab', { name: 'Файлы', exact: true }).click()
        await page.waitForFunction(() => !document.querySelector('.file-loading'), { timeout: 20000 })
        const listing = await page.evaluate(() => window.desktop.listDirectory('/'))
        result.directory = { path: listing.path, entries: listing.entries.length, directories: listing.entries.filter(item => item.kind === 'directory').length, files: listing.entries.filter(item => item.kind === 'file').length }
      }
      await page.screenshot({ path: join(output, `live-${port}.png`) })
      break
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  if (result.result === 'not-started') result = { ...result, result: 'timeout', connection: (await page.evaluate(() => window.desktop.snapshot())).connection }
} catch (error) {
  result = { ...result, result: 'test-error', error: error instanceof Error ? error.message : String(error) }
  if (page) {
    try { result.logs = (await page.evaluate(() => window.desktop.snapshot())).logs.slice(-30) } catch { /* app exited */ }
  }
} finally {
  if (page) {
    try { await page.evaluate(() => window.desktop.disconnect()); result.closed = true } catch { result.closed = false }
  }
  await app.close()
  await writeFile(join(output, `live-${port}.json`), JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify(result, null, 2))
}
