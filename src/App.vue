<script setup>
// Allocator console: change weights, simulate, sign with Phantom, send. Built and simulated by api/ (lib/admin.js);
// this page only signs.
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { session, connect, signTxs } from './wallet.js'

const short = (a, head = 4, tail = 4) => `${a.slice(0, head)}…${a.slice(-tail)}`
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const usdFull = (v) => (Number.isFinite(v) ? money.format(v) : '—')
const pct = (v, d = 2) => (Number.isFinite(v) ? `${v.toFixed(d)}%` : '—')
const txUrl = (s) => `https://solscan.io/tx/${s}`

const data = ref(null)
const loadError = ref('')
const weights = reactive({})
const rebalance = ref(true)
const built = ref(null)
const builtAt = ref(0)
const busy = ref('')
const log = ref([])
const say = (text, href) => log.value.push({ text, href })

async function call(path, body) {
  const res = await fetch(
    path,
    body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
  )
  const out = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(out.error ?? `Request failed (${res.status})`), out)
  return out
}

async function load() {
  try {
    data.value = await call('/api/vault')
    loadError.value = ''
    reset()
  } catch (e) {
    loadError.value = e.message
  }
}
function reset() {
  for (const a of data.value.allocations) weights[a.reserve] = a.weight
  built.value = null
}
onMounted(load)

const role = computed(() => {
  if (!data.value || !session.address) return null
  if (session.address === data.value.allocationAdmin) return 'allocation admin'
  if (session.address === data.value.admin) return 'vault admin'
  return ''
})
const weightOf = (a) => Math.max(0, Math.trunc(Number(weights[a.reserve]) || 0))
const changed = computed(() => (data.value?.allocations ?? []).filter((a) => weightOf(a) !== a.weight))
const changes = () => Object.fromEntries(changed.value.map((a) => [a.reserve, weightOf(a)]))

// An estimate: the program splits by weight, the unallocated weight keeps its part idle, caps cut the excess.
// The wallet that signs: the connected one if the vault knows it, else the allocation admin, so that a missing balance
// shows before Phantom is even open.
const signer = computed(() => (role.value ? session.address : data.value?.allocationAdmin))
const funds = ref(null)
watch([signer, data], async ([wallet]) => {
  funds.value = null
  if (!wallet) return
  const out = await call(`/api/status?wallet=${wallet}`).catch(() => null)
  if (wallet === signer.value) funds.value = out
})
const rows = computed(() => {
  const d = data.value
  if (!d) return []
  const sum = d.allocations.reduce((s, a) => s + weightOf(a), d.unallocatedWeight)
  return d.allocations.map((a) => {
    const edited = weightOf(a) !== a.weight
    const est = edited ? Math.min(sum ? (d.total * weightOf(a)) / sum : 0, a.cap ?? Infinity) : a.target
    const move = est - a.invested
    return {
      ...a,
      edited,
      est,
      move,
      share: d.total ? (a.invested / d.total) * 100 : 0,
      estShare: d.total ? (est / d.total) * 100 : 0,
      stuck: -move > a.withdrawable + 0.01,
    }
  })
})

watch([weights, rebalance, () => session.address], () => (built.value = null))
const step = (a, by) => (weights[a.reserve] = Math.max(0, weightOf(a) + by))
const exitAll = () => data.value.allocations.forEach((a) => (weights[a.reserve] = 0))

async function connectWallet() {
  try {
    await connect()
    loadError.value = ''
  } catch (e) {
    loadError.value = e.message
  }
}

async function build() {
  built.value = await call('/api/tx', {
    wallet: session.address,
    weights: changes(),
    rebalance: rebalance.value,
  })
  builtAt.value = Date.now()
  return built.value
}

async function simulate() {
  busy.value = 'simulate'
  log.value = []
  try {
    const b = await build()
    if (!b.txs.length) say('Nothing to send.')
    else
      say(
        `Simulation OK · ${b.changes.length} weight change(s), ${b.moves.length} fund move(s), ` +
          `${b.txs.length} transaction(s)`,
      )
    for (const m of b.moves) say(`${m.amount < 0 ? 'Withdraw' : 'Invest'} ${usdFull(Math.abs(m.amount))} · ${m.name}`)
    for (const p of b.pending) say(`Left for later: ${p.name}, ${p.why}`)
  } catch (e) {
    built.value = null
    say(e.message)
  }
  busy.value = ''
}

async function confirm(signature) {
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 2000))
    const s = await call(`/api/status?signature=${signature}`).catch(() => null)
    if (s?.status === 'confirmed') return say(`Confirmed ${short(signature, 6, 6)}`, txUrl(signature))
    if (s?.status === 'failed') return say(`Failed on-chain: ${s.error}`, txUrl(signature))
  }
  say(`Not confirmed yet, check before sending again: ${short(signature, 6, 6)}`, txUrl(signature))
}

async function relay(wallet, tx) {
  try {
    const { signature } = await call('/api/send', { wallet, tx })
    say(`Sent ${short(signature, 6, 6)}`, txUrl(signature))
    return signature
  } catch (e) {
    say(e.message)
    return e.signature ?? null // the RPC answer was lost: it may still land
  }
}

async function send() {
  busy.value = 'send'
  try {
    // A blockhash lasts about a minute: an older build is redone (and simulated again) before signing.
    if (Date.now() - builtAt.value > 30_000) await build()
    const wallet = session.address
    say('Approve in Phantom…')
    const signatures = []
    // All sent before waiting on any: they don't depend on each other.
    for (const tx of await signTxs(built.value.txs)) signatures.push(await relay(wallet, tx))
    await Promise.all(signatures.filter(Boolean).map(confirm))
    await load()
  } catch (e) {
    say(e.message)
  }
  built.value = null
  busy.value = ''
}

const signed = (v) => (v > -0.005 ? '+' : '−') + usdFull(Math.abs(v))
</script>

<template>
  <header class="ad-nav">
    <img src="/logo-mark-128.png" alt="" width="34" height="34" />
    <span class="ad-brand">nysa</span>
    <span class="ad-chip">Allocator</span>
  </header>
  <main class="ad-main">
  <div class="ad-head">
    <h1 class="n-h1">{{ data?.name ?? 'Vault' }} <span class="serif ad-pink">allocation</span></h1>
    <div class="ad-actions">
      <button v-if="!session.address" class="n-btn-grad" @click="connectWallet">Connect Phantom</button>
      <span v-else class="ad-chip" :class="{ bad: role === '' }">
        {{ short(session.address, 4, 4) }} · {{ role === '' ? 'not an admin of this vault' : (role ?? 'checking…') }}
      </span>
      <button class="ad-btn" :disabled="!!busy" @click="load">Refresh</button>
    </div>
  </div>

  <p v-if="loadError" class="ad-warn" role="alert">{{ loadError }}</p>
  <div v-if="!data" class="ad-card"><span class="n-skel" /></div>

  <template v-else>
    <section class="ad-card ad-wallet" aria-label="Signing wallet">
      <div class="ad-row">
        <div>
          <div class="ad-label">{{ role === 'vault admin' ? 'Vault admin wallet' : 'Allocation admin wallet' }}</div>
          <a class="ad-addr n-num" :href="`https://solscan.io/account/${signer}`" target="_blank" rel="noopener"
            >{{ signer }} ↗</a
          >
        </div>
        <div class="ad-balances n-num">
          <div><span class="ad-label">SOL for fees</span>{{ funds ? funds.sol.toFixed(4) : '—' }}</div>
          <div>
            <span class="ad-label">{{ data.symbol }} for rounding</span
            ><span :class="{ 'ad-amber': funds && !funds.token }">{{ funds ? funds.token.toFixed(2) : '—' }}</span>
          </div>
        </div>
      </div>
      <p v-if="funds && !funds.sol" class="ad-warn" role="alert">No SOL: this wallet cannot pay any fee.</p>
      <p v-if="funds && !funds.token" class="ad-warn" role="alert">
        No {{ data.symbol }}: send it a few cents, or some fund moves will fail. Weight changes still work.
      </p>
      <p v-if="role !== 'vault admin'" class="ad-label ad-can">
        Can change the weights of the markets below and move funds. Cannot add markets, change the unallocated weight,
        fees or admins.
      </p>
      <p v-if="session.address && role === ''" class="ad-warn" role="alert">
        Phantom is on another wallet: switch it to the one above.
      </p>
    </section>

    <div class="ad-stats">
      <div class="ad-card">
        <div class="ad-label">Total in vault</div>
        <div class="ad-big">{{ usdFull(data.total) }}</div>
      </div>
      <div class="ad-card">
        <div class="ad-label">Idle now</div>
        <div class="ad-big">{{ usdFull(data.idle) }}</div>
        <div class="ad-label">target {{ usdFull(data.idleTarget) }}</div>
      </div>
      <div class="ad-card">
        <div class="ad-label">Unallocated weight</div>
        <div class="ad-big">{{ data.unallocatedWeight }}</div>
        <div class="ad-label">only the vault admin can change it</div>
      </div>
    </div>

    <div class="ad-cols">
      <section class="ad-list">
        <article v-for="a in rows" :key="a.reserve" class="ad-card" :class="{ edited: a.edited }">
          <div class="ad-row">
            <div>
              <h2>{{ a.name }}</h2>
              <div class="ad-label">
                {{ a.collateral.join(', ') || 'USDC reserve' }} · supply APY {{ pct(a.supplyApy) }} · utilization
                {{ pct(a.utilization, 1) }}
              </div>
            </div>
            <div class="ad-actions">
              <button class="ad-step" aria-label="Lower weight" @click="step(a, -5)">−</button>
              <input
                v-model="weights[a.reserve]"
                class="ad-input"
                inputmode="numeric"
                :aria-label="`Weight of ${a.name}`"
              />
              <button class="ad-step" aria-label="Raise weight" @click="step(a, 5)">+</button>
              <button class="ad-btn danger" @click="weights[a.reserve] = 0">Exit</button>
            </div>
          </div>
          <div class="ad-bar"><div :style="{ width: `${Math.min(a.estShare, 100)}%` }" /></div>
          <div class="ad-nums n-num">
            <div><span class="ad-label">Invested</span>{{ usdFull(a.invested) }} · {{ pct(a.share, 1) }}</div>
            <div><span class="ad-label">Target</span>{{ usdFull(a.est) }} · {{ pct(a.estShare, 1) }}</div>
            <div>
              <span class="ad-label">Move</span
              ><span :class="a.move < 0 ? 'ad-amber' : 'ad-green'">{{ signed(a.move) }}</span>
            </div>
            <div><span class="ad-label">Withdrawable now</span>{{ usdFull(a.withdrawable) }}</div>
          </div>
          <p v-if="a.stuck" class="ad-warn">
            Only {{ usdFull(a.withdrawable) }} can leave now. Run it again as borrowers repay.
          </p>
        </article>
      </section>

      <aside class="ad-card ad-side">
        <h2>Review changes</h2>
        <div v-if="changed.length">
          <div v-for="a in changed" :key="a.reserve" class="ad-label">
            {{ a.name }}: weight {{ a.weight }} → {{ weightOf(a) }}
          </div>
        </div>
        <div v-else class="ad-label">No weight changes. You can still move funds to the current targets.</div>
        <label class="ad-check">
          <input v-model="rebalance" type="checkbox" />
          Move funds together with the weights
        </label>
        <button class="ad-btn" :disabled="!!busy || !role || (!changed.length && !rebalance)" @click="simulate">
          {{ busy === 'simulate' ? 'Simulating…' : '1 · Simulate' }}
        </button>
        <button class="n-btn-grad ad-wide" :disabled="!!busy || !built?.txs.length" @click="send">
          {{ busy === 'send' ? 'Sending…' : '2 · Sign with Phantom and send' }}
        </button>
        <div v-if="log.length" class="ad-log" role="status">
          <div v-for="(l, i) in log" :key="i">
            <a v-if="l.href" :href="l.href" target="_blank" rel="noopener">{{ l.text }} ↗</a>
            <template v-else>{{ l.text }}</template>
          </div>
        </div>
        <button class="ad-btn danger" :disabled="!!busy" @click="exitAll">Emergency: exit every market</button>
        <button class="ad-btn quiet" :disabled="!!busy" @click="reset">Reset to on-chain weights</button>
      </aside>
    </div>

    <h2 class="ad-section serif">Assets we are exposed to</h2>
    <div v-for="a in rows" :key="a.reserve" class="ad-card ad-assets">
      <h2>
        {{ a.name }} <span class="ad-label">· our USDC {{ usdFull(a.invested) }}</span>
      </h2>
      <p v-if="!a.allAssets" class="ad-warn">The RPC would not list this market: only our own reserve shows.</p>
      <div class="ad-scroll">
        <table class="n-num">
          <thead>
            <tr>
              <th>Asset</th>
              <th>Price</th>
              <th>Deposited</th>
              <th>Borrowed</th>
              <th>Available</th>
              <th>Max / liq LTV</th>
              <th>Borrow APY</th>
              <th>Oracle age</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="x in a.assets" :key="x.reserve">
              <td>{{ x.symbol }}</td>
              <td>${{ x.price.toFixed(4) }}</td>
              <td>{{ usdFull(x.depositedUsd) }}</td>
              <td>{{ usdFull(x.borrowedUsd) }}</td>
              <td>{{ usdFull(x.availableUsd) }}</td>
              <td>{{ pct(x.maxLtv, 0) }} / {{ pct(x.liqLtv, 0) }}</td>
              <td>{{ pct(x.borrowApy) }}</td>
              <td :class="{ 'ad-amber': x.oracleAge > x.maxOracleAge }">
                {{ x.oracleAge == null ? '—' : `${x.oracleAge}s` }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </template>
  </main>
</template>

<style scoped>
.ad-nav {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 16px 32px;
  border-bottom: 1px solid var(--n-line);
}
.ad-brand {
  font-size: 18px;
  font-weight: 500;
}
.ad-main {
  max-width: 1400px;
  margin: 0 auto;
  padding: 28px 32px 64px;
}
@media (max-width: 640px) {
  .ad-nav,
  .ad-main {
    padding-left: 16px;
    padding-right: 16px;
  }
}
.ad-head,
.ad-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.ad-head {
  margin-bottom: 24px;
}
h2 {
  font-size: 16px;
  font-weight: 600;
}
.ad-pink {
  color: var(--n-pink);
}
.ad-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.ad-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
  margin-bottom: 20px;
}
.ad-card {
  background: var(--n-bg-2);
  border: 1px solid var(--n-line);
  border-radius: 16px;
  padding: 18px;
}
.ad-card.edited {
  border-color: var(--n-pink);
}
.ad-label {
  display: block;
  font-size: 12px;
  font-weight: 400;
  color: var(--n-text-3);
}
.ad-big {
  font-size: 22px;
  font-weight: 600;
}
.ad-cols {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 20px;
}
.ad-list {
  flex: 999 1 620px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ad-side {
  flex: 1 1 320px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ad-step,
.ad-input {
  height: 44px;
  border: 1px solid var(--n-line-2);
  border-radius: 12px;
}
.ad-step {
  width: 44px;
  font-size: 20px;
  background: var(--n-bg-3);
}
.ad-input {
  width: 92px;
  text-align: center;
  font-family: var(--mono);
  font-size: 18px;
  background: #000;
}
.ad-btn,
.ad-wide {
  min-height: 44px;
  justify-content: center;
}
.ad-btn {
  border: 1px solid var(--n-line-2);
  border-radius: 999px;
  padding: 0 18px;
  font-size: 13px;
  font-weight: 600;
}
.ad-btn.danger {
  border-color: var(--n-red);
  color: var(--n-red);
}
.ad-btn.quiet {
  border-color: transparent;
  color: var(--n-text-3);
}
button:disabled {
  opacity: 0.4;
  cursor: default;
}
.ad-chip {
  font-size: 12px;
  border: 1px solid var(--n-line-2);
  border-radius: 999px;
  padding: 8px 14px;
}
.ad-chip.bad {
  border-color: var(--n-red);
  color: var(--n-red);
}
.ad-bar {
  height: 8px;
  margin: 14px 0;
  border-radius: 8px;
  background: var(--n-line);
  overflow: hidden;
}
.ad-bar div {
  height: 100%;
  background: var(--n-grad);
}
.ad-nums {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
  font-size: 13px;
}
.ad-check {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  font-size: 13px;
}
.ad-check input {
  width: 20px;
  height: 20px;
  accent-color: var(--m1);
}
.ad-log {
  background: #000;
  border-radius: 12px;
  padding: 12px;
  font-family: var(--mono);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.ad-log a {
  color: var(--n-pink);
}
.ad-warn {
  margin-top: 10px;
  font-size: 12px;
  color: var(--n-amber);
}
.ad-wallet {
  margin-bottom: 12px;
}
.ad-addr {
  font-size: 15px;
  overflow-wrap: anywhere;
}
.ad-balances {
  display: flex;
  gap: 28px;
  font-size: 18px;
  font-weight: 600;
}
.ad-can {
  margin-top: 10px;
}
.ad-green {
  color: var(--n-green);
}
.ad-amber {
  color: var(--n-amber);
}
.ad-section {
  margin: 32px 0 12px;
  font-size: 30px;
  font-weight: 400;
}
.ad-assets {
  margin-bottom: 12px;
}
.ad-scroll {
  overflow-x: auto;
  margin-top: 10px;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
th,
td {
  padding: 8px 10px 8px 0;
  text-align: left;
  white-space: nowrap;
  border-top: 1px solid var(--n-line);
}
th {
  font-size: 11px;
  font-weight: 400;
  color: var(--n-text-3);
}
</style>
