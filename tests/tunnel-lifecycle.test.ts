import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
const mocks = vi.hoisted(() => ({ spawn: vi.fn(), createServer: vi.fn(), createConnection: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('node:net', () => ({ createServer: mocks.createServer, createConnection: mocks.createConnection }))
import { TunnelSupervisor } from '../src/main/services/tunnel-supervisor'
const profile = { id: 'test', name: 'Test', endpoint: 'wss://relay.example', port: 2022, username: 'root', certificatePath: '/tmp/a cert.crt', tlsKeyPath: '/tmp/a key.key', sshKeyPath: '/tmp/ssh' }
function childProcess() {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() })
  child.kill.mockImplementation(() => { queueMicrotask(() => child.emit('exit', 0, 'SIGTERM')); return true })
  return child
}
beforeEach(() => {
  vi.clearAllMocks()
  mocks.createServer.mockImplementation(() => {
    const server = Object.assign(new EventEmitter(), { listen: vi.fn(), close: vi.fn() })
    server.listen.mockImplementation((_options, callback) => { queueMicrotask(callback); return server })
    server.close.mockImplementation(callback => { callback(); return server })
    return server
  })
  mocks.createConnection.mockImplementation(() => {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn() })
    queueMicrotask(() => socket.emit('connect')); return socket
  })
})
describe('owned tunnel process lifecycle', () => {
  it('spawns literal argv without a shell and stops only its owned child', async () => {
    const child = childProcess(); mocks.spawn.mockReturnValue(child)
    const exit = vi.fn(); const log = vi.fn(); const supervisor = new TunnelSupervisor(log, exit)
    await supervisor.start('/application/wstunnel', profile, new AbortController().signal)
    expect(mocks.spawn).toHaveBeenCalledWith('/application/wstunnel', expect.arrayContaining(['/tmp/a key.key', '/tmp/a cert.crt']), expect.objectContaining({ shell: false, windowsHide: true }))
    child.stderr.write('test diagnostic\n')
    expect(log).toHaveBeenCalledWith('test diagnostic')
    await supervisor.stop()
    expect(child.kill).toHaveBeenCalledWith('SIGTERM'); expect(exit).not.toHaveBeenCalled()
  })
  it('collects complete upstream errors, resets diagnostics and ignores late output from the old child', async () => {
    const first = childProcess(); const second = childProcess(); mocks.spawn.mockReturnValueOnce(first).mockReturnValueOnce(second)
    const supervisor = new TunnelSupervisor(() => {}, () => {})
    await supervisor.start('/application/wstunnel', profile, new AbortController().signal)
    first.stderr.write('Caused by: Invalid status code: ')
    expect(supervisor.connectionFailure()).toBeNull()
    first.stderr.write('400\n')
    expect(supervisor.connectionFailure()).toContain('HTTP 400')
    await supervisor.stop()
    await supervisor.start('/application/wstunnel', profile, new AbortController().signal)
    first.stderr.write('Invalid status code: 403\n')
    expect(supervisor.connectionFailure()).toBeNull()
    await supervisor.stop()
  })
  it('passes explicitly selected legacy TLS and direct environment to the owned child', async () => {
    const child = childProcess(); mocks.spawn.mockReturnValue(child)
    const supervisor = new TunnelSupervisor(() => {}, () => {})
    await supervisor.start('/application/wstunnel', { ...profile, verifyTls: false, useEnvironmentProxy: false }, new AbortController().signal)
    const [, args, options] = mocks.spawn.mock.calls[0]
    expect(args).not.toContain('--tls-verify-certificate')
    expect(Object.keys(options.env).some(key => /proxy/i.test(key))).toBe(false)
    await supervisor.stop()
  })
  it('reports an unexpected owned child exit', async () => {
    const child = childProcess(); mocks.spawn.mockReturnValue(child)
    const exit = vi.fn(); const supervisor = new TunnelSupervisor(() => {}, exit)
    await supervisor.start('/application/wstunnel', profile, new AbortController().signal)
    child.emit('exit', 7, null)
    expect(exit).toHaveBeenCalledWith(expect.stringContaining('7'))
    await supervisor.stop()
  })
  it('preserves a concrete relay error when the owned child exits', async () => {
    const child = childProcess(); mocks.spawn.mockReturnValue(child)
    const exit = vi.fn(); const supervisor = new TunnelSupervisor(() => {}, exit)
    await supervisor.start('/application/wstunnel', profile, new AbortController().signal)
    child.stderr.write('Invalid status code: 400\n')
    child.emit('exit', 1, null)
    expect(exit).toHaveBeenCalledWith(expect.stringContaining('HTTP 400'))
    await supervisor.stop()
  })
  it('does not spawn when a cancelled connection finishes port validation', async () => {
    const abort = new AbortController(); abort.abort()
    const supervisor = new TunnelSupervisor(() => {}, () => {})
    await expect(supervisor.start('/application/wstunnel', profile, abort.signal)).rejects.toThrow('отменено')
    expect(mocks.spawn).not.toHaveBeenCalled()
  })
  it('ignores late exit of an old child after a new one starts', async () => {
    const first = childProcess(); const second = childProcess(); mocks.spawn.mockReturnValueOnce(first).mockReturnValueOnce(second)
    const exit = vi.fn(); const supervisor = new TunnelSupervisor(() => {}, exit)
    await supervisor.start('/application/wstunnel', profile, new AbortController().signal); await supervisor.stop()
    await supervisor.start('/application/wstunnel', profile, new AbortController().signal)
    first.emit('exit', 2, null)
    expect(exit).not.toHaveBeenCalled()
    await supervisor.stop()
  })
})
