import type { LogEntry } from '../../shared/contracts'
export class BoundedLog {
  private entries: LogEntry[] = []
  private sequence = 0
  private secrets: string[] = []
  constructor(private emit: (entry: LogEntry) => void) {}
  setRedactions(paths: string[]): void { this.secrets = paths.filter(Boolean).sort((a, b) => b.length - a.length) }
  add(source: LogEntry['source'], level: LogEntry['level'], text: string): void {
    let safe = text.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    for (const path of this.secrets) safe = safe.split(path).join('[файл ключа]')
    const entry = { id: ++this.sequence, time: Date.now(), source, level, text: safe.slice(0, 4000) }
    this.entries.push(entry)
    if (this.entries.length > 500) this.entries.splice(0, this.entries.length - 500)
    this.emit(entry)
  }
  get(): LogEntry[] { return [...this.entries] }
}
