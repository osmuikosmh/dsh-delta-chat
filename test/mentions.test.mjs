import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { normalizeMentionText } = await import('../lib/mentions.js')
const { OukCore } = await import('../lib/core.js')

test('mention text uses kernel person placeholders for platform ids and names', () => {
  const mentions = [
    { id: '2DB02', name: 'raycube', personId: 'p-bot' },
    { id: 'B913FE', name: '判玉良', personId: 'p-owner' },
  ]
  assert.equal(normalizeMentionText('@2DB02 看这个 @判玉良', mentions), '[@p-bot] 看这个 [@p-owner]')
  assert.equal(normalizeMentionText('邮箱 foo@2DB02.test', mentions), '邮箱 foo@2DB02.test')
  assert.equal(normalizeMentionText('保留 @unknown', mentions), '保留 @unknown')
})

test('old history mentions are normalized when state loads', async () => {
  const home = tempDir('ouk-mention-history-')
  process.env.DSH_HOME = home
  const stateFile = path.join(home, 'ouk', 'state.json')
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 3,
    people: { 'p-bot': { id: 'p-bot', name: 'raycube', identities: [] } },
    conversations: {
      'dsh-im:qq:1|group:g': {
        key: 'dsh-im:qq:1|group:g',
        adapterId: 'dsh-im',
        chatId: 'qq:1|group:g',
        personId: 'p-bot',
        isGroup: true,
        history: [{
          seq: 1,
          role: 'friend',
          name: '小明',
          text: '@2DB02 看这个',
          mentions: [{ id: '2DB02', name: 'raycube', personId: 'p-bot' }],
          ts: 1,
        }],
      },
    },
    seen: [],
    schedules: [],
    adapterEnabled: {},
  }))
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const entry = core.conversation('dsh-im', 'qq:1|group:g').history[0]
  assert.equal(entry.text, '[@p-bot] 看这个')
  await core.stop()
})
