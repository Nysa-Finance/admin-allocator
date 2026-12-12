import { handler } from '../lib/http.js'
import { send } from '../lib/send.js'

export default handler('POST', (b) => send(b))
