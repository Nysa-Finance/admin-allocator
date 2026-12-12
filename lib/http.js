// One handler for Vercel functions and the Vite dev server (plain Node req/res).
import { UserError } from './chain.js'

async function body(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? JSON.parse(req.body) : req.body
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 4096) throw new UserError('Request too large')
  }
  return JSON.parse(raw)
}

export const handler = (method, run) => async (req, res) => {
  const reply = (status, data) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(data))
  }
  if (req.method !== method) return reply(405, { error: 'Method not allowed' })
  try {
    if (method === 'POST' && !String(req.headers['content-type']).startsWith('application/json'))
      throw new UserError('Expected application/json')
    reply(200, await run(method === 'POST' ? await body(req) : new URL(req.url, 'http://x').searchParams))
  } catch (e) {
    if (e instanceof UserError || e instanceof SyntaxError)
      return reply(400, { error: e.message, signature: e.signature })
    // Name and status only: a message can carry the RPC URL, and the URL carries the key.
    console.error('[api]', req.url, e?.name, e?.context?.statusCode ?? '')
    reply(502, { error: 'The RPC did not answer, try again.', signature: e?.signature })
  }
}
