import { _electron } from 'playwright-core'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const executablePath = resolve(process.argv[2] ?? 'release/mac-arm64/Wstun UI.app/Contents/MacOS/Wstun UI')
const output = resolve('artifacts')
await mkdir(output, { recursive: true })
const userData = await mkdtemp(join(tmpdir(), 'wstun-native-smoke-'))
const launch = () => _electron.launch({ executablePath, args: [`--user-data-dir=${userData}`], timeout: 30000 })
let app = await launch()
const password = 'synthetic-native-smoke-password'
let persisted = false
try {
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.getByText('Готово к подключению', { exact: true }).waitFor()
  assert(await page.evaluate(() => typeof window.desktop?.snapshot === 'function'), 'preload bridge is available')
  const snapshot = await page.evaluate(() => window.desktop.snapshot())
  assert.equal(snapshot.connection.phase, 'idle')
  assert.equal(snapshot.binaryAvailable, true, 'packaged wstunnel passes integrity validation')
  assert.equal(snapshot.platform, process.platform)
  const security = await app.evaluate(({ BrowserWindow }) => {
    const preferences = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences()
    return { sandbox: preferences.sandbox, contextIsolation: preferences.contextIsolation, nodeIntegration: preferences.nodeIntegration }
  })
  assert.deepEqual(security, { sandbox: true, contextIsolation: true, nodeIntegration: false })
  assert.equal(await page.locator('.preview-banner').count(), 0)
  const terminal = await page.locator('.xterm').elementHandle()
  await page.screenshot({ path: join(output, 'desktop-macos-light.png') })
  await page.getByRole('button', { name: 'Открыть настройки профиля' }).click()
  const dialog = page.getByRole('dialog', { name: 'Настройки подключения' })
  await dialog.waitFor()
  const tls = page.getByRole('checkbox', { name: 'Проверять TLS-сертификат relay' })
  const proxy = page.getByRole('checkbox', { name: 'Использовать HTTP proxy из окружения' })
  assert.equal(await tls.isChecked(), false, 'preconfigured relay matches the approved legacy script')
  assert.equal(await proxy.isChecked(), false, 'no implicit environment proxy')
  assert.equal(await page.getByText(/Сбросить доверие|Доверять ключу|SHA256:/).count(), 0)
  await tls.check(); assert.equal(await page.locator('.tls-warning').count(), 0); await tls.uncheck()
  await page.getByLabel('Пользователь SSH', { exact: true }).fill('smoke-user')
  const field = page.getByLabel('Пароль SSH', { exact: true })
  assert.equal(await field.getAttribute('type'), 'password')
  await field.fill(password)
  await page.getByRole('button', { name: 'Показать пароль' }).click()
  assert.equal(await field.getAttribute('type'), 'text')
  await page.getByRole('button', { name: 'Скрыть пароль' }).click()
  const remember = page.getByRole('checkbox', { name: 'Запомнить на этом компьютере' })
  persisted = snapshot.credentials.canPersist
  if (persisted) await remember.check()
  else assert.equal(await remember.isDisabled(), true)
  await dialog.getByRole('button', { name: 'Тёмная', exact: true }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark', 'stale profile save preserves current theme')
  assert.equal(await terminal.evaluate(element => element === document.querySelector('.xterm')), true, 'theme switch preserves terminal instance')
  const saved = await page.evaluate(() => window.desktop.snapshot())
  assert.equal(JSON.stringify(saved).includes(password), false, 'snapshot and logs contain no password')
  assert.equal(saved.settings.theme, 'dark')
  assert.equal(saved.credentials.byProfile[saved.settings.activeProfileId].storage, persisted ? 'saved' : 'session')
  assert.equal((await readFile(join(userData, 'credentials.json'), 'utf8')).includes(password), false)
  assert.equal((await readFile(join(userData, 'settings.json'), 'utf8')).includes(password), false)
  await page.getByRole('button', { name: 'Открыть настройки профиля' }).click()
  assert.equal(await field.inputValue(), '', 'password never returns to the renderer')
  await dialog.evaluate(element => { element.scrollTop = 0 })
  await page.screenshot({ path: join(output, 'desktop-settings-dark.png') })
  await page.getByRole('button', { name: 'Добавить профиль' }).click()
  assert.equal(await tls.isChecked(), true, 'new profiles require TLS verification')
  assert.equal(await page.getByLabel('Имя профиля').inputValue(), 'Профиль 2')
  await page.keyboard.press('Escape')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(700, 580))
  await page.getByRole('button', { name: 'Открыть настройки профиля' }).click()
  await page.getByRole('button', { name: 'Сохранить', exact: true }).scrollIntoViewIfNeeded()
  const settingsLayout = await dialog.evaluate(element => ({ width: element.clientWidth, scrollWidth: element.scrollWidth, bottom: element.getBoundingClientRect().bottom, height: innerHeight }))
  assert(settingsLayout.scrollWidth <= settingsLayout.width + 1, 'profile settings fit minimum window width')
  assert(settingsLayout.bottom <= settingsLayout.height, 'profile settings fit minimum window height')
  await page.screenshot({ path: join(output, 'desktop-settings-compact.png') })
  await page.keyboard.press('Escape')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1220, 820))
  for (const theme of ['light', 'dark']) {
    await page.locator('.rail-bottom').getByRole('button', { name: theme === 'light' ? 'Светлая' : 'Тёмная', exact: true }).click()
    await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme)
    await page.getByRole('tab', { name: 'Файлы', exact: true }).click()
    await page.locator('.content-empty strong').getByText('SFTP ожидает подключения').waitFor()
    assert(await page.getByRole('button', { name: 'Загрузить', exact: true }).isDisabled())
    await page.screenshot({ path: join(output, `desktop-files-${theme}.png`) })
    await page.getByRole('tab', { name: 'Журнал', exact: true }).click()
    await page.getByText('Приложение готово. Выберите порт устройства и сертификаты.').waitFor()
    await page.screenshot({ path: join(output, `desktop-logs-${theme}.png`) })
    await page.getByRole('tab', { name: 'Терминал', exact: true }).click()
  }
  const layout = await page.evaluate(() => ({
    footerBottom: document.querySelector('.status-bar').getBoundingClientRect().bottom,
    height: innerHeight,
    terminalBackground: getComputedStyle(document.querySelector('.xterm-viewport')).backgroundColor,
    horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
    surface: getComputedStyle(document.querySelector('.connection-rail')).backgroundColor,
  }))
  assert(layout.footerBottom <= layout.height + 1, 'status bar stays inside the window')
  assert.equal(layout.terminalBackground, 'rgb(13, 27, 53)', 'terminal retains its fixed dark theme')
  assert.equal(layout.surface, 'rgb(21, 36, 58)')
  assert.equal(layout.horizontalOverflow, false)
  await page.screenshot({ path: join(output, 'desktop-macos.png') })
  assert.deepEqual(errors, [], 'renderer has no runtime errors')
  await app.close()
  app = await launch()
  const reopened = await app.firstWindow()
  await reopened.getByText('Готово к подключению', { exact: true }).waitFor()
  const restarted = await reopened.evaluate(() => window.desktop.snapshot())
  assert.equal(restarted.settings.theme, 'dark')
  assert.equal(await reopened.evaluate(() => document.documentElement.dataset.theme), 'dark')
  assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'dark')
  assert.equal(restarted.credentials.byProfile[restarted.settings.activeProfileId].hasPassword, persisted)
  if (persisted) {
    const disk = JSON.parse(await readFile(join(userData, 'credentials.json'), 'utf8'))
    const entry = Object.values(disk.entries)[0]
    const decrypted = await app.evaluate(async ({ safeStorage }, { encrypted, expected }) => {
      return (await safeStorage.decryptStringAsync(Buffer.from(encrypted, 'base64'))).result === expected
    }, { encrypted: entry.encrypted, expected: password })
    assert.equal(decrypted, true, 'OS-encrypted password decrypts after restart without entering renderer')
  }
  await reopened.screenshot({ path: join(output, 'desktop-restarted-dark.png') })
  console.log(JSON.stringify({ result: 'passed', native: true, packaged: true, platform: snapshot.platform, binaryIntegrity: snapshot.binaryAvailable, security, themeRestart: true, passwordPersistence: persisted, screenshot: 'artifacts/desktop-macos.png', remoteDeviceContacted: false }, null, 2))
} finally { await app.close() }
