import { handler } from '../lib/http.js'
import { status, funds } from '../lib/send.js'

export default handler('GET', (q) => (q.has('wallet') ? funds(q.get('wallet')) : status(q.get('signature'))))
