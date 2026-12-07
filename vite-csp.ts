import type { Plugin } from 'vite'
// Production uses the strict HTML policy; only local Vite development needs HMR.
export function developmentCsp(): Plugin {
  let development = false
  return {
    name: 'wstun-development-csp',
    config(_config, environment) { return environment.command === 'serve' ? { html: { cspNonce: 'wstun-local-dev' } } : undefined },
    configResolved(config) { development = config.command === 'serve' },
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!development) return html
        return html.replace("script-src 'self'", "script-src 'self' 'nonce-wstun-local-dev'")
          .replace("connect-src 'none'", "connect-src 'self' ws://127.0.0.1:* ws://localhost:*")
      },
    },
  }
}
