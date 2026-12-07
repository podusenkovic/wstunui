import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { resolve, join } from 'node:path'
import { Client } from 'ssh2'
const remotePort = Number(process.argv[2])
if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) throw new Error('Invalid device port')
const root = resolve('release/mac-arm64/Wstun UI.app/Contents/Resources/wstunnel')
const binary = join(root, 'wstunnel')
const integrity = JSON.parse(await readFile(join(root, 'integrity.json'), 'utf8'))
if (createHash('sha256').update(await readFile(binary)).digest('hex') !== integrity.binarySha256) throw new Error('Binary integrity mismatch')
const tlsKey = join(homedir(), 'wstunnel/test-ecc.key')
const tlsCert = join(homedir(), 'wstunnel/test-ecc.crt')
const endpoint = 'wss://c.dijitallab.ru'
const localPort = await new Promise((resolve, reject) => {
  const server = createServer(); server.on('error', reject)
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)) })
})
const logs = []
const environment = { ...process.env, NO_COLOR: '1', RUST_LOG: 'info' }
if (process.argv.includes('--direct')) for (const name of Object.keys(environment)) if (/proxy/i.test(name)) delete environment[name]
const child = spawn(binary, ['client', ...(process.argv.includes('--legacy') ? [] : ['--tls-verify-certificate']), '--local-to-remote', `tcp://127.0.0.1:${localPort}:localhost:${remotePort}`, endpoint, '--tls-private-key', tlsKey, '--tls-certificate', tlsCert], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: environment })
let result = { remotePort, localPort, endpoint, authenticated: false, remoteWrites: false }
let terminated = false
const redacted = text => text.replace(/\x1b\[[0-9;]*m/g, '').split(tlsKey).join('[TLS key]').split(tlsCert).join('[TLS certificate]')
for (const stream of [child.stdout, child.stderr]) stream.on('data', buffer => { const text = redacted(buffer.toString('utf8')).slice(0, 8000); logs.push(text); if (logs.length > 30) logs.shift() })
child.on('error', error => { result.processError = error.message })
child.on('exit', (code, signal) => { terminated = true; result.processExit = { code, signal } })
try {
  await new Promise(resolve => setTimeout(resolve, 350))
  result = await new Promise(resolve => {
    const ssh = new Client()
    let done = false
    const finish = update => { if (done) return; done = true; clearTimeout(timer); resolve({ ...result, ...update }); ssh.destroy() }
    const timer = setTimeout(() => finish({ status: 'ssh-timeout' }), 20000)
    ssh.on('error', error => finish({ status: 'ssh-error', message: error.message }))
    ssh.on('close', () => finish({ status: 'ssh-closed-before-handshake' }))
    ssh.once('handshake', () => finish({ status: 'ssh-handshake-observed' }))
    // Probe transport only: no host pinning, credentials, shell or SFTP requests.
    ssh.connect({ host: '127.0.0.1', port: localPort, username: 'root', readyTimeout: 19000,
      hostVerifier: () => true, authHandler: () => false })
  })
} finally {
  if (!terminated) {
    await new Promise(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 2500)
      const deadline = setTimeout(resolve, 4000)
      child.once('exit', () => { clearTimeout(timer); clearTimeout(deadline); resolve() })
      child.kill('SIGTERM')
    })
  }
  result.logs = logs
  result.ownedTunnelClosed = terminated
  await mkdir('artifacts', { recursive: true })
  await writeFile(`artifacts/probe-${remotePort}.json`, JSON.stringify(result, null, 2), { mode: 0o600 })
  console.log(JSON.stringify(result, null, 2))
}
