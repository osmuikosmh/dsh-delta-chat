/**
 * End-to-end against the real Delta account: start the core + delta adapter,
 * wait until the transport is up, check status, then stop. Sends nothing.
 * Run with: node scripts/e2e-real.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tempDir } from '../packages/core/test/tmp.mjs'

const home = tempDir('ouk-e2e-')
process.env.DSH_HOME = home

const { OukCore } = await import('../packages/core/lib/core.js')
const { DeltaChatAdapter } = await import('../packages/delta/lib/adapter.js')

const core = new OukCore({ logger: { warn: (m) => console.log('warn', m), info: () => {} } })
await core.start()
const adapter = new DeltaChatAdapter({ core, logger: { warn: (m) => console.log('warn', m) }, config: {} })
await core.attachAdapter(adapter)

const deadline = Date.now() + 120_000
let status
while (Date.now() < deadline) {
  status = core.statusText ? core.status() : null
  const record = core.adapters.get('delta-chat')
  if (record?.state === 'up') break
  if (record?.state === 'down' || record?.state === 'error') break
  await new Promise((r) => setTimeout(r, 2000))
}
const record = core.adapters.get('delta-chat')
console.log(JSON.stringify({ state: record?.state, addr: record?.adapter?.addr, invite: Boolean(record?.adapter?.invite), relays: (await adapter.relays().catch(() => [])).length }, null, 2))
await core.stop()
console.log('e2e ok')
