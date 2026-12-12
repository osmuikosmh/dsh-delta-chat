import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const root = path.join(os.homedir(), '.dsh', 'ouk')
const legacy = JSON.parse(fs.readFileSync(path.join(root, 'state.legacy.json'), 'utf8'))
const { transformLegacyState } = await import('../packages/core/lib/migrate.js')
const state = transformLegacyState(legacy, {})
fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(state, null, 2))
console.log({ people: Object.keys(state.people || {}).length, conversations: Object.keys(state.conversations || {}).length, version: state.version })
