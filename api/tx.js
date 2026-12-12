import { handler } from '../lib/http.js'
import { buildAdminTx } from '../lib/admin.js'

export default handler('POST', (b) => buildAdminTx(b))
