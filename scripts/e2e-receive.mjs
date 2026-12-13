/**
 * Real two-account round trip: account B (standalone, not attached to the
 * core) secure-joins account A's invite and sends a message; A runs inside the
 * core with a stub brain that answers "pong". Checks both lines end up in A's
 * transcript. This exercises RPC, secure join, inbound pipeline and outbound.
 *
 * Run with: node scripts/e2e-receive.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tempDir } from '../packages/core/test/tmp.mjs'

const here = path.dirname(new URL(import.meta.url).pathname)
process.env.DSH_HOME = tempDir('ouk-e2e-recv-')

const { OukCore } = await import(`${here}/../packages/core/lib/core.js`)
const { DeltaChatAdapter } = await import(`${here}/../packages/delta/lib/adapter.js`)
const { Engine } = await import(`${here}/../packages/core/lib/engine.js`)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (m) => console.log(m)

const core = new OukCore({ logger: { warn: log } })
await core.start()
const A = new DeltaChatAdapter({ core, logger: { warn: log }, config: {} })
await core.attachAdapter(A)

const engine = new Engine(core, { brain: async () => 'pong', memory: { absorb: async () => false }, logger: { warn: log }, gapMs: 0 })
engine.start()

// A second account, deliberately outside the core: it is another human.
const B = new DeltaChatAdapter({
  core: { root: core.root, audit() {}, markAdapterDown() {}, conversationForSession: () => null },
  logger: { warn: log },
  config: {},
  dataDir: path.join(core.root, 'adapters', 'dc-probe'),
})
B.id = 'dc-probe'
await B.start()

const untilUp = async (adapter) => {
  for (let i = 0; i < 60 && !adapter.accountId; i += 1) await sleep(2000)
  if (!adapter.accountId) throw new Error('account did not come up')
}
await untilUp(A)
await untilUp(B)
log(`A=${A.addr}  B=${B.addr}`)

const chatId = await B.rpc.call('secure_join', [B.accountId, A.invite], { timeoutMs: 120_000 })
let ready = false
for (let i = 0; i < 40 && !ready; i += 1) {
  const full = await B.rpc.call('get_full_chat_by_id', [B.accountId, Number(chatId)]).catch(() => null)
  ready = Boolean(full?.canSend)
  if (!ready) await sleep(3000)
}
if (!ready) throw new Error('secure join did not finish')
await B.rpc.call('send_msg', [B.accountId, Number(chatId), { text: 'e2e ping' }], { timeoutMs: 60_000 })
log('sent e2e ping')

const deadline = Date.now() + 120_000
let sawPing = false
let sawPong = false
let conversation = null
let fingerprints = 0
while (Date.now() < deadline) {
  for (const item of Object.values(core.state.conversations)) {
    const texts = (item.history || []).map((line) => line.text)
    if (texts.includes('e2e ping')) {
      conversation = item
      sawPing = true
      sawPong ||= texts.includes('pong')
      fingerprints = (core.person(item.personId)?.fingerprints || []).length
    }
  }
  if (sawPing && sawPong) break
  await sleep(2000)
}
engine.stop()
console.log(JSON.stringify({ adapter: core.adapters.get('delta-chat')?.state, sawPing, sawPong, turns: conversation?.history?.length || 0, fingerprints }, null, 2))
await B.stop()
await core.stop()
if (!sawPing || !sawPong || !fingerprints) process.exitCode = 1
console.log(sawPing && sawPong ? 'e2e receive ok' : 'e2e receive FAILED')
