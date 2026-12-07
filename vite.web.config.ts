import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'
import { developmentCsp } from './vite-csp'
export default defineConfig({
  root: resolve('src/renderer'),
  plugins: [react(), developmentCsp()],
  server: { port: 5173, strictPort: true },
})
