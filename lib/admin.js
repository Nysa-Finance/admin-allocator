// The allocator console (/admin): change the weights of reserves a vault already has, and move its funds to match.
// Read fresh from chain (not the market snapshot: this is for emergencies). Signed by the allocation admin or vault
// admin; the program enforces that, the check here only gives a readable error.
import {
  KaminoMarket,
  KaminoVault,
  KaminoVaultClient,
  ReserveAllocationConfig,
  getSingleReserve,
  getCurrentLedgerInstant,
  DEFAULT_RECENT_SLOT_DURATION_MS,
} from '@kamino-finance/klend-sdk'
import { address, createNoopSigner, isAddress } from '@solana/kit'
import Decimal from 'decimal.js'
import { VAULT, TOKENS, MARKETS } from './config.js'
import { rpc, NONE } from './rpc.js'
import { UserError, buildSimulated } from './chain.js'

const SPLIT_ABOVE = 1100 // bytes: room for Phantom's guard instruction
export const MAX_WEIGHT = 1_000_000
const SLOT = DEFAULT_RECENT_SLOT_DURATION_MS
const vaultClient = new KaminoVaultClient(rpc, SLOT)
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`
const n = (d) => (d == null ? 0 : Number(d.toString()))

// { reserve: weight } from the browser → the weights that actually change. Only reserves the vault already has.
export function weightChanges(current, weights = {}) {
  if (typeof weights !== 'object' || weights === null || Array.isArray(weights)) throw new UserError('Invalid weights')
  return Object.entries(weights)
    .map(([reserve, weight]) => {
      if (!current.has(reserve)) throw new UserError('The vault does not allocate to this reserve')
      if (!Number.isInteger(weight) || weight < 0 || weight > MAX_WEIGHT)
        throw new UserError(`A weight is a whole number from 0 to ${MAX_WEIGHT}`)
      return { reserve, from: current.get(reserve), to: weight }
    })
    .filter((c) => c.from !== c.to)
}

// Reserves away from their target allocation (more than 0.1% of the vault), most over-allocated first. The program
// refuses an invest into a reserve within minInvestDelaySlots of its last one.
async function offTarget(state, reserves, now) {
  const [holdings, target] = await Promise.all([
    vaultClient.getVaultHoldings(state, now, reserves, now),
    vaultClient.getVaultComputedReservesAllocation(state, now, reserves, now),
  ])
  const lastInvest = new Map(entries(state).map((x) => [String(x.reserve), Number(x.lastInvestSlot)]))
  const total = Number(holdings.totalAUMIncludingFees)
  return [...reserves.keys()]
    .map((a) => ({
      a,
      gap: n(target.targetReservesAllocation.get(a)) - n(holdings.investedInReserves.get(a)),
      readyIn: Math.max(0, lastInvest.get(String(a)) + Number(state.minInvestDelaySlots) - Number(now.slot)),
    }))
    .filter((x) => Math.abs(x.gap) > total * 0.001)
    .sort((x, y) => x.gap - y.gap)
}

async function load(v) {
  const kv = new KaminoVault(rpc, address(v.address), SLOT)
  const state = await kv.getState()
  const reserves = new Map(
    await Promise.all(vaultClient.getVaultReserves(state).map(async (a) => [a, await getSingleReserve(a, rpc, SLOT)])),
  )
  const now = await getCurrentLedgerInstant(rpc)
  return { kv: KaminoVault.loadWithClientAndState(vaultClient, kv.address, state), state, reserves, now }
}

const entries = (state) => state.vaultAllocationStrategy.filter((x) => String(x.reserve) !== NONE)
const weightsOf = (state) => new Map(entries(state).map((x) => [String(x.reserve), n(x.targetAllocationWeight)]))
const clone = (o, patch) => Object.assign(Object.create(Object.getPrototypeOf(o)), o, patch)
// The vault as it will be once `changes` land.
function withWeights(state, changes) {
  const to = new Map(changes.map((c) => [c.reserve, c.to]))
  return clone(state, {
    vaultAllocationStrategy: state.vaultAllocationStrategy.map((x) =>
      to.has(String(x.reserve))
        ? clone(x, {
            targetAllocationWeight: new x.targetAllocationWeight.constructor(String(to.get(String(x.reserve)))),
          })
        : x,
    ),
  })
}
// …and once `lamports` have moved from idle into a reserve (negative: out of it).
function withMove(state, reserve, r, lamports) {
  const BN = state.tokenAvailable.constructor
  const bn = (d) => new BN(Decimal.max(d, 0).floor().toFixed(0))
  const rate = new Decimal(r.getCollateralExchangeRate().toString()) // cTokens per token
  return clone(state, {
    tokenAvailable: bn(new Decimal(state.tokenAvailable.toString()).minus(lamports)),
    vaultAllocationStrategy: state.vaultAllocationStrategy.map((x) =>
      String(x.reserve) === reserve
        ? clone(x, { ctokenAllocation: bn(new Decimal(x.ctokenAllocation.toString()).plus(rate.mul(lamports))) })
        : x,
    ),
  })
}

// Reserves of a lending market, so the console shows what the vault's USDC is lent against. Listing them needs
// getProgramAccounts, which some RPC plans refuse: then only the vault's own reserve shows.
const marketLists = new Map()
async function reservesOf(market, fallback) {
  const hit = marketLists.get(market)
  if (hit && Date.now() - hit.at < 60_000) return hit.value
  let value
  try {
    const loaded = await KaminoMarket.load(rpc, address(market), SLOT)
    value = { full: true, reserves: loaded.getReserves() }
  } catch (e) {
    console.warn('[admin] market reserves unavailable', short(market), e?.context?.statusCode ?? e?.name)
    value = { full: false, reserves: [fallback] }
  }
  marketLists.set(market, { at: Date.now(), value })
  return value
}

function assetRow(r, now) {
  const f = 10 ** Number(r.state.liquidity.mintDecimals)
  const price = n(r.getOracleMarketPrice())
  const usd = (raw) => (n(raw) / f) * price
    const updated = Number(r.tokenOraclePrice?.timestamp ?? 0)
  return {
    reserve: String(r.address),
    symbol: TOKENS[String(r.state.liquidity.mintPubkey)] ?? r.getTokenSymbol(),
    price,
    depositedUsd: usd(r.getTotalSupply()),
    borrowedUsd: usd(r.getBorrowedAmount()),
    availableUsd: usd(r.getLiquidityAvailableAmount()),
    utilization: r.calculateUtilizationRatio() * 100,
    maxLtv: r.stats.loanToValue * 100,
    liqLtv: r.stats.liquidationThreshold * 100,
    borrowApy: r.totalBorrowAPY(now) * 100,
    oracleAge: updated ? Math.max(Number(now.blockTime) - updated, 0) : null,
    maxOracleAge: Number(r.state.config.tokenInfo.maxAgePriceSeconds),
  }
}

export async function readAdminVault() {
  const { state, reserves, now } = await load(VAULT)
  const dec = Number(state.tokenMintDecimals)
  const [holdings, target, free] = await Promise.all([
    vaultClient.getVaultHoldings(state, now, reserves, now),
    vaultClient.getVaultComputedReservesAllocation(state, now, reserves, now),
    vaultClient.getReserveAllocationAvailableLiquidityToWithdraw(state, now, reserves),
  ])
  const total = n(holdings.totalAUMIncludingFees) - n(holdings.pendingFees)
  const allocations = await Promise.all(
    entries(state).map(async (x) => {
      const a = x.reserve
      const r = reserves.get(a)
      const market = String(r.state.lendingMarket)
      const list = await reservesOf(market, r)
      const assets = list.reserves.map((one) => assetRow(one, now))
      return {
        reserve: String(a),
        market,
        name: MARKETS[market]?.name ?? short(market),
        collateral: MARKETS[market] ? [MARKETS[market].collateral] : [],
        weight: n(x.targetAllocationWeight),
        cap: String(x.tokenAllocationCap) === '18446744073709551615' ? null : n(x.tokenAllocationCap) / 10 ** dec,
        invested: n(holdings.investedInReserves.get(a)),
        target: n(target.targetReservesAllocation.get(a)),
        withdrawable: n(free.get(a)) / 10 ** dec,
        supplyApy: r.totalSupplyAPY(now) * 100,
        utilization: r.calculateUtilizationRatio() * 100,
        assets: assets.filter((one) => one.depositedUsd > 0 || one.reserve === String(a)),
        allAssets: list.full,
      }
    }),
  )
  return {
    name: VAULT.name,
    address: VAULT.address,
    admin: String(state.vaultAdminAuthority),
    allocationAdmin: String(state.allocationAdmin),
    symbol: TOKENS[String(state.tokenMint)] ?? '',
    total,
    idle: n(holdings.available),
    idleTarget: n(target.targetUnallocatedAmount),
    unallocatedWeight: n(state.unallocatedWeight),
    unallocatedCap: n(state.unallocatedTokensCap) / 10 ** dec,
    allocations,
  }
}

// Builds what to sign. Everything in one transaction when it fits. Otherwise one per reserve to withdraw from (its
// weight change and the withdrawal together, so each stands on its own), plus one for the other weight changes; they
// are signed with one wallet approval. Deposits that need that money first are listed in `pending`: asking again once
// these land picks them up.
export async function buildAdminTx({ wallet, weights, rebalance }) {
  if (!isAddress(String(wallet))) throw new UserError('Invalid wallet address')
  const { kv, state, reserves, now } = await load(VAULT)
  if (wallet !== String(state.allocationAdmin) && wallet !== String(state.vaultAdminAuthority))
    throw new UserError('This wallet is neither the allocation admin nor the admin of the vault')
  const changes = weightChanges(weightsOf(state), weights)
  if (!changes.length && !rebalance) throw new UserError('Nothing to change')

  const signer = createNoopSigner(address(wallet))
  const dec = Number(state.tokenMintDecimals)
  const nameOf = (a) => {
    const market = String(reserves.get(a).state.lendingMarket)
    return MARKETS[market]?.name ?? short(market)
  }
  const updates = new Map()
  for (const c of changes) {
    const entry = entries(state).find((x) => String(x.reserve) === c.reserve)
    // The cap stays as it is (the ctoken cap too: not sending it preserves it).
    const config = new ReserveAllocationConfig(
      { address: entry.reserve, state: reserves.get(entry.reserve).state },
      c.to,
      new Decimal(entry.tokenAllocationCap.toString()).div(new Decimal(10).pow(dec)),
    )
    updates.set(c.reserve, (await vaultClient.updateReserveAllocationIxs(kv, config, signer)).updateReserveAllocationIx)
    c.name = nameOf(entry.reserve)
  }

  const lookupTables = String(state.vaultLookupTable) === NONE ? [] : [String(state.vaultLookupTable)]
  const writable = [VAULT.address, ...reserves.keys()].map(String)
  const build = (list) => buildSimulated({ wallet, instructions: list, lookupTables, writable })
  // One reserve's move, and what the program will move. A plain invest asks for the whole gap and fails if the
  // reserve lacks the liquidity, so then the withdrawal is capped to what is there (a hair less: others withdraw too).
  const invest = async (after, a, gap) => {
    const want = new Decimal(Math.abs(gap)).mul(10 ** dec)
    let lamports = Decimal.min(want, new Decimal(after.tokenAvailable.toString()))
    let cap = null
    if (gap < 0) {
      const free = await vaultClient.getReserveAllocationAvailableLiquidityToWithdraw(after, now, reserves)
      const available = new Decimal((free.get(a) ?? 0).toString())
      // a real shortfall only: a full exit reads a few lamports short from rounding, and must not leave 0.1% behind
      if (available.lt(want.mul(0.999))) cap = available.mul(0.999).floor()
      lamports = (cap ?? want).neg()
    }
    const vaultAfter = KaminoVault.loadWithClientAndState(vaultClient, kv.address, after)
    const reserve = { address: a, state: reserves.get(a).state }
    const ixs = cap
      ? cap.gt(0)
        ? await vaultClient.investSingleReserveWithMaxAmountIxs(signer, vaultAfter, reserve, cap.toFixed(0), reserves)
        : []
      : await vaultClient.investSingleReserveIxs(signer, vaultAfter, reserve, reserves)
    return { ixs, lamports }
  }

  const off = []
  const pending = []
  if (rebalance) {
    // most over-allocated first, so the money is out before it goes in
    for (const x of await offTarget(withWeights(state, changes), reserves, now)) {
      const move = { a: x.a, reserve: String(x.a), name: nameOf(x.a), gap: x.gap }
      if (x.readyIn)
        pending.push({ ...move, why: `invested too recently, ready in ${Math.ceil((x.readyIn * SLOT) / 1000)}s` })
      else off.push(move)
    }
  }
  const moved = (m, lamports) => ({ reserve: m.reserve, name: m.name, amount: lamports.div(10 ** dec).toNumber() })

  // All in one.
  const together = async () => {
    let after = withWeights(state, changes)
    const ixs = [...updates.values()]
    const moves = []
    for (const m of off) {
      const { ixs: move, lamports } = await invest(after, m.a, m.gap)
      if (!move.length) return null
      after = withMove(after, m.reserve, reserves.get(m.a), lamports)
      ixs.push(...move)
      moves.push(moved(m, lamports))
    }
    if (!ixs.length) return null
    const tx = await build(ixs)
    return tx.size > SPLIT_ABOVE ? null : { txs: [tx], moves }
  }

  let plan = null
  try {
    plan = await together()
  } catch (e) {
    console.warn('[admin] single transaction not possible:', e?.message)
  }
  if (!plan) {
    const txs = []
    const moves = []
    const covered = new Set()
    for (const m of off) {
      if (m.gap > 0) {
        pending.push({ ...m, why: 'needs idle funds: run again once the withdrawals land' })
        continue
      }
      // A reserve whose own weight is unchanged is over target because of the other changes: those go with it.
      const own = changes.filter((c) => c.reserve === m.reserve)
      const applied = own.length ? own : changes
      try {
        const after = withWeights(state, applied)
        const { ixs: move, lamports } = await invest(after, m.a, m.gap)
        if (!move.length) {
          pending.push({ ...m, why: 'no liquidity to withdraw right now' })
          continue
        }
        const tx = await build([...applied.map((c) => updates.get(c.reserve)), ...move])
        txs.push(tx)
        moves.push(moved(m, lamports))
        applied.forEach((c) => covered.add(c.reserve))
      } catch (e) {
        console.warn('[admin] withdraw', short(m.reserve), e?.message)
        pending.push({ ...m, why: e instanceof UserError ? e.message : 'could not build this move' })
      }
    }
    // The other weight changes must land even if no money can move: their error is the one to show.
    const rest = [...updates].filter(([reserve]) => !covered.has(reserve)).map(([, ix]) => ix)
    if (rest.length) txs.unshift(await build(rest))
    plan = { txs, moves }
  }

  return {
    txs: plan.txs.map((t) => t.tx),
    changes,
    moves: plan.moves,
    pending: pending.map((p) => ({ reserve: p.reserve, name: p.name, why: p.why })),
  }
}
