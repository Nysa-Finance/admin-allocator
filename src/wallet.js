// Phantom through the Wallet Standard (extension, or Phantom's in-app browser on a phone). Sign only: the server sends.
import { reactive } from 'vue'
import { getWallets } from '@wallet-standard/app'

export const session = reactive({ address: null })
const CHAIN = 'solana:mainnet'
let wallet = null
let account = null

const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes))
const use = (next) => {
  account = next ?? null
  session.address = account?.address ?? null
}

export async function connect() {
  const usable = getWallets()
    .get()
    .filter((w) => 'standard:connect' in w.features && 'solana:signTransaction' in w.features)
  wallet = usable.find((w) => w.name === 'Phantom') ?? usable[0]
  if (!wallet) throw new Error('Phantom not found: enable the extension, or open this page in Phantom.')
  const { accounts } = await wallet.features['standard:connect'].connect()
  use(accounts[0])
  wallet.features['standard:events']?.on('change', ({ accounts: next }) => next && use(next[0]))
}

// Several transactions take one approval.
export async function signTxs(txs) {
  const out = await wallet.features['solana:signTransaction'].signTransaction(
    ...txs.map((tx) => ({ account, chain: CHAIN, transaction: fromBase64(tx) })),
  )
  return out.map((o) => toBase64(o.signedTransaction))
}
