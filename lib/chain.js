// Compile, price and simulate a transaction (as the main app's server/tx.js). No keys here: the wallet signs.
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget'
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  TRANSACTION_SIZE_LIMIT,
} from '@solana/kit'
import { rpc } from './rpc.js'

export class UserError extends Error {}

const MAX_CU = 1_400_000
// An emergency must land: a floor well above the usual fee (400k CU at 50,000 = 0.00002 SOL).
const PRIORITY_MIN = 50_000
const PRIORITY_MAX = 1_000_000

async function priorityFee(accounts) {
  try {
    const recent = await rpc.getRecentPrioritizationFees(accounts.map(address)).send()
    const paid = recent
      .map((f) => Number(f.prioritizationFee))
      .filter((f) => f > 0)
      .sort((a, b) => a - b)
    return Math.min(PRIORITY_MAX, Math.max(PRIORITY_MIN, paid[Math.floor(paid.length * 0.75)] ?? 0))
  } catch {
    return PRIORITY_MIN
  }
}

async function lookup(tables) {
  if (!tables.length) return {}
  const { value } = await rpc.getMultipleAccounts(tables.map(address), { encoding: 'jsonParsed' }).send()
  return Object.fromEntries(
    value.map((acc, i) => [tables[i], (acc?.data?.parsed?.info?.addresses ?? []).map(address)]),
  )
}

// Simulated with the maximum compute limit, then compiled again with a 30% margin over what it used. Throws on a
// failed simulation, so a failing transaction never reaches the wallet.
export async function buildSimulated({ wallet, instructions, lookupTables, writable }) {
  const [{ value: blockhash }, price, luts] = await Promise.all([
    rpc.getLatestBlockhash({ commitment: 'confirmed' }).send(),
    priorityFee(writable),
    lookup(lookupTables),
  ])
  const compile = (units) => {
    const tx = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(wallet), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) =>
        appendTransactionMessageInstructions(
          [
            getSetComputeUnitLimitInstruction({ units }),
            getSetComputeUnitPriceInstruction({ microLamports: price }),
            ...instructions,
          ],
          m,
        ),
      (m) => (Object.keys(luts).length ? compressTransactionMessageUsingAddressLookupTables(m, luts) : m),
      compileTransaction,
    )
    const size = getTransactionEncoder().encode(tx).length
    if (size > TRANSACTION_SIZE_LIMIT) throw new UserError(`Transaction is ${size} bytes, too large`)
    return { size, tx: getBase64EncodedWireTransaction(tx) }
  }
  const first = compile(MAX_CU)
  const { value } = await rpc
    .simulateTransaction(first.tx, {
      encoding: 'base64',
      sigVerify: false,
      commitment: 'confirmed',
      replaceRecentBlockhash: true,
    })
    .send()
  if (value.err) {
    if (value.err === 'AccountNotFound') throw new UserError('This wallet has no SOL for the fee')
    // Each move's cToken rounding (a lamport or so) is paid by the signer, in the vault's token.
    if (value.logs?.some((l) => l === 'Program log: Error: insufficient funds'))
      throw new UserError('Send a little USDC (a few cents) to this wallet: each fund move charges it the rounding')
    const hint = [...(value.logs ?? [])].reverse().find((l) => /Error Message|failed|insufficient/i.test(l))
    throw new UserError(`Simulation failed${hint ? ': ' + hint.replace(/^Program log: /, '') : ''}`)
  }
  const used = Number(value.unitsConsumed ?? 0)
  return used ? compile(Math.min(MAX_CU, Math.ceil(used * 1.3) + 20_000)) : first
}
