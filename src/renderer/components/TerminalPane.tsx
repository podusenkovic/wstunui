import { useEffect, useLayoutEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { DesktopApi } from '../../shared/contracts'

interface TerminalPaneProps {
  api: DesktopApi
  visible: boolean
  connected: boolean
  shellReady: boolean
  sessionKey: string
  onReopen: () => void
}

export function TerminalPane({ api, visible, connected, shellReady, sessionKey, onReopen }: TerminalPaneProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const connectedRef = useRef(connected)
  const shellReadyRef = useRef(shellReady)
  connectedRef.current = connected
  shellReadyRef.current = shellReady

  // A layout effect ensures this direct IPC subscription is ready before App's snapshot effect.
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const terminal = new Terminal({
      fontFamily: '"JetBrains Mono", ui-monospace, monospace',
      fontSize: 13,
      lineHeight: 1.45,
      cursorBlink: true,
      theme: { background: '#0D1B35', foreground: '#DCE7FF', cursor: '#E7EFFD', selectionBackground: '#315CDE88', black: '#10203E', brightBlack: '#7790B8', green: '#7ED3B3', brightGreen: '#A5E7CE', red: '#FC9797', brightRed: '#FFC0C0', blue: '#90B7FF', brightBlue: '#C5D7FF', white: '#DCE7FF', brightWhite: '#FFFFFF' },
      scrollback: 5000,
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    terminalRef.current = terminal
    fitRef.current = fit
    const resize = () => {
      try {
        fit.fit()
        api.terminalResize(terminal.cols, terminal.rows)
      } catch { /* terminal can be hidden while layout settles */ }
    }
    const observer = new ResizeObserver(resize)
    observer.observe(host)
    const inputSubscription = terminal.onData(data => {
      if (!connectedRef.current || !shellReadyRef.current) return
      try { api.terminalInput(data) } catch { /* IPC failure is surfaced by connection state */ }
    })
    const stopEvents = api.onEvent(event => {
      if (event.type !== 'terminal') return
      // Acknowledge only after xterm has accepted the chunk, preserving backend backpressure.
      terminal.write(event.data, () => {
        try { api.terminalAck(event.sequence) } catch { /* never throw from an xterm write callback */ }
      })
    })
    requestAnimationFrame(resize)
    return () => {
      stopEvents()
      inputSubscription.dispose()
      observer.disconnect()
      terminal.dispose()
      terminalRef.current = null
      fitRef.current = null
    }
  }, [api])

  useEffect(() => {
    if (!sessionKey) return
    terminalRef.current?.clear()
  }, [sessionKey])

  useEffect(() => {
    if (!visible) return
    const timer = window.setTimeout(() => {
      const terminal = terminalRef.current
      if (!terminal) return
      try {
        fitRef.current?.fit()
        api.terminalResize(terminal.cols, terminal.rows)
      } catch { /* wait for a future resize */ }
    }, 0)
    return () => window.clearTimeout(timer)
  }, [api, visible])

  return <section className="terminal-surface" aria-label="SSH терминал">
    <div className="terminal-host" ref={hostRef} />
    {connected && !shellReady && <div className="terminal-cover"><span>Оболочка закрыта</span><button className="ghost-on-dark" type="button" onClick={onReopen}>Открыть оболочку</button></div>}
  </section>
}
