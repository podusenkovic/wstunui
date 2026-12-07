export type Phase = 'idle' | 'starting' | 'connecting' | 'passphrase' | 'connected' | 'stopping' | 'error'
export type Theme = 'light' | 'dark'
export interface Profile {
  id: string
  name: string
  endpoint: string
  verifyTls?: boolean
  useEnvironmentProxy?: boolean
  port: number
  username: string
  certificatePath: string
  tlsKeyPath: string
  sshKeyPath: string
}
export interface Settings { profiles: Profile[]; activeProfileId: string; theme?: Theme }
export type PasswordUpdate = { profileId: string; action: 'set'; password: string; remember: boolean }
  | { profileId: string; action: 'keep'; remember: boolean }
  | { profileId: string; action: 'clear' }
export interface CredentialStatus { hasPassword: boolean; storage: 'none' | 'session' | 'saved'; error?: string }
export interface CredentialsSnapshot { canPersist: boolean; byProfile: Record<string, CredentialStatus>; notice?: string }
export interface ConnectionState {
  phase: Phase
  message: string
  profileId?: string
  connectedAt?: number
  sftp: 'idle' | 'ready' | 'unavailable'
  sftpError?: string
  shell: 'idle' | 'ready' | 'closed'
}
export interface LogEntry { id: number; time: number; level: 'info' | 'warn' | 'error'; source: 'app' | 'tunnel' | 'ssh'; text: string }
export interface RemoteEntry { name: string; path: string; kind: 'directory' | 'file' | 'symlink' | 'other'; size: number; modified: number; mode: number }
export interface DirectoryListing { path: string; entries: RemoteEntry[] }
export interface Transfer {
  id: string
  name: string
  direction: 'upload' | 'download'
  size: number
  bytes: number
  status: 'active' | 'done' | 'cancelled' | 'error'
  error?: string
}
export type Prompt = { id: string; kind: 'passphrase'; keyName: string; canUsePassword?: boolean }
export interface Snapshot {
  settings: Settings
  credentials: CredentialsSnapshot
  connection: ConnectionState
  logs: LogEntry[]
  transfers: Transfer[]
  prompt: Prompt | null
  version: string
  platform: string
  binaryAvailable: boolean
}
export type AppEvent = { type: 'connection'; value: ConnectionState }
  | { type: 'log'; value: LogEntry }
  | { type: 'terminal'; data: string; sequence: number }
  | { type: 'transfer'; value: Transfer }
  | { type: 'prompt'; value: Prompt | null }
  | { type: 'credentials'; value: CredentialsSnapshot }
  | { type: 'theme'; value: Theme }
export interface DesktopApi {
  snapshot(): Promise<Snapshot>
  saveSettings(settings: Settings, passwords?: PasswordUpdate[]): Promise<Settings>
  setTheme(theme: Theme): Promise<Theme>
  chooseFile(kind: 'certificate' | 'tlsKey' | 'sshKey'): Promise<string | null>
  connect(profileId: string): Promise<void>
  disconnect(): Promise<void>
  respondPrompt(id: string, response: string | null, usePassword?: boolean): Promise<void>
  terminalInput(data: string): void
  terminalResize(cols: number, rows: number): void
  terminalAck(sequence: number): void
  reopenShell(): Promise<void>
  listDirectory(path: string): Promise<DirectoryListing>
  upload(directory: string): Promise<void>
  download(path: string): Promise<void>
  cancelTransfer(id: string): Promise<void>
  onEvent(listener: (event: AppEvent) => void): () => void
}
declare global { interface Window { desktop?: DesktopApi } }
