import { handler } from '../lib/http.js'
import { readAdminVault } from '../lib/admin.js'

export default handler('GET', () => readAdminVault())
