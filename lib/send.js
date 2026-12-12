// Relay a signed transaction and report its status. Vercel functions keep no memory, so what may be sent is decided
// from the transaction itself: signed by one of the vault's two admins, and calling only vault-related programs.
import {
  address,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  isAddress,
  isSolanaError,
  verifySignature,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE as PREFLIGHT,
} from '@solana/kit'
import { KaminoVault, DEFAULT_RECENT_SLOT_DURATION_MS } from '@kamino-finance/klend-sdk'
import { rpc } from './rpc.js'
import { UserError } from './chain.js'
import { VAULT } from './config.js'

export const PROGRAMS = new Set([
  'KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd', // Kamino vaults
  'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD', // Kamino Lend
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', // SPL Token
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', // Associated Token Account
  'ComputeBudget111111111111111111111111111111',
  'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95', // Lighthouse: Phantom adds it when signing
])

export async function refusal(tx, wallet, admins) {
  let messageBytes, signatures, message
  try {
    ;({ messageBytes, signatures } = getTransactionDecoder().decode(Buffer.from(tx, 'base64')))
    message = getCompiledTransactionMessageDecoder().decode(messageBytes)
  } catch {
    return 'Invalid transaction'
  }
  if (!admins.includes(wallet)) return 'This wallet is not an admin of the vault'
  const accounts = message.staticAccounts.map(String)
  if (
    accounts[0] !== wallet ||
    !signatures[wallet] ||
    !(await verifySignature(await getPublicKeyFromAddress(address(wallet)), signatures[wallet], messageBytes))
  )
    return 'The transaction is not signed by this wallet'
  if (message.instructions.some((ix) => !PROGRAMS.has(accounts[ix.programAddressIndex])))
    return 'The transaction calls a program this console does not use'
  return null
}

export async function send({ tx, wallet }) {
  if (typeof tx !== 'string' || tx.length > 2000 || typeof wallet !== 'string') throw new UserError('Invalid request')
  const state = await new KaminoVault(rpc, address(VAULT.address), DEFAULT_RECENT_SLOT_DURATION_MS).getState()
  const no = await refusal(tx, wallet, [String(state.allocationAdmin), String(state.vaultAdminAuthority)])
  if (no) throw new UserError(no)
  const { signatures } = getTransactionDecoder().decode(Buffer.from(tx, 'base64'))
  const signature = getBase58Decoder().decode(signatures[wallet])
  try {
    await rpc.sendTransaction(tx, { encoding: 'base64', preflightCommitment: 'confirmed' }).send()
  } catch (error) {
    if (isSolanaError(error, PREFLIGHT)) {
      const hint = (error.context?.logs ?? []).find((l) => /error|failed/i.test(l))
      throw new UserError(`The network refused it, nothing was sent${hint ? ': ' + hint : ''}`)
    }
    // The answer was lost: it may still land, so the page needs the signature to watch for it.
    error.signature = signature
    throw error
  }
  return { signature }
}

export async function status(signature) {
  if (!/^\w{64,90}$/.test(signature ?? '')) throw new UserError('Invalid signature')
  const s = (await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send()).value[0]
  if (s?.err) return { status: 'failed', error: JSON.stringify(s.err, (_, v) => (typeof v === 'bigint' ? String(v) : v)) }
  return { status: ['confirmed', 'finalized'].includes(s?.confirmationStatus) ? 'confirmed' : 'pending' }
}

// What a wallet needs before an emergency: SOL for the fee and some of the vault's token for each move's rounding.
export async function funds(wallet) {
  if (!isAddress(wallet)) throw new UserError('Invalid wallet address')
  const state = await new KaminoVault(rpc, address(VAULT.address), DEFAULT_RECENT_SLOT_DURATION_MS).getState()
  const [sol, tokens] = await Promise.all([
    rpc.getBalance(address(wallet)).send(),
    rpc.getTokenAccountsByOwner(address(wallet), { mint: state.tokenMint }, { encoding: 'jsonParsed' }).send(),
  ])
  return {
    sol: Number(sol.value) / 1e9,
    token: tokens.value.reduce((sum, a) => sum + Number(a.account.data.parsed.info.tokenAmount.uiAmountString), 0),
  }
}
