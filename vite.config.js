import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'

// `npm run dev` serves api/*.js too, as Vercel does in production.
const api = () => ({
  name: 'api',
  configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      const name = req.url.match(/^\/api\/(vault|tx|send|status)(\?|$)/)?.[1]
      if (!name) return next()
      const { default: handler } = await server.ssrLoadModule(`/api/${name}.js`)
      await handler(req, res)
    })
  },
})

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, '')
  process.env.SOLANA_RPC ??= env.SOLANA_RPC
  return { plugins: [vue(), api()], build: { target: 'es2022' } }
})
