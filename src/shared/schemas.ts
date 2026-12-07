import { z } from 'zod'
const localPath = z.string().max(4096).refine(v => !v.includes('\0'), 'Недопустимый путь')
export const profileSchema = z.object({
  id: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().trim().min(1).max(80),
  endpoint: z.string().max(2048).url().refine(v => {
    const u = new URL(v)
    return u.protocol === 'wss:' && !u.username && !u.password && !u.hash && !u.search
  }, 'Нужен адрес wss:// без паролей и query-параметров'),
  verifyTls: z.boolean().default(true),
  useEnvironmentProxy: z.boolean().default(false),
  port: z.number().int().min(0).max(65535),
  username: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_.-]+$/),
  certificatePath: localPath,
  tlsKeyPath: localPath,
  sshKeyPath: localPath,
}).strict()
export const settingsSchema = z.object({
  profiles: z.array(profileSchema).min(1).max(40), activeProfileId: z.string().max(100), theme: z.enum(['light', 'dark']).default('light'),
}).strict().refine(s => new Set(s.profiles.map(p => p.id)).size === s.profiles.length && s.profiles.some(p => p.id === s.activeProfileId), 'Некорректный список профилей')
export const remotePathSchema = z.string().min(1).max(4096).refine(v => v.startsWith('/') && !/[\0\r\n]/.test(v), 'Нужен абсолютный путь')
export const idSchema = z.string().min(1).max(100)
export const passwordUpdateSchema = z.discriminatedUnion('action', [
  z.object({ profileId: idSchema, action: z.literal('set'), password: z.string().min(1).max(1024), remember: z.boolean() }).strict(),
  z.object({ profileId: idSchema, action: z.literal('keep'), remember: z.boolean() }).strict(),
  z.object({ profileId: idSchema, action: z.literal('clear') }).strict(),
])
export const saveSettingsSchema = z.object({ settings: settingsSchema, passwords: z.array(passwordUpdateSchema).max(40).default([]) }).strict()
export const themeSchema = z.enum(['light', 'dark'])
export const promptResponseSchema = z.object({ id: idSchema, response: z.union([z.string().max(1024), z.null()]), usePassword: z.boolean().optional() }).strict()
export const terminalSizeSchema = z.object({ cols: z.number().int().min(2).max(500), rows: z.number().int().min(1).max(300) }).strict()
