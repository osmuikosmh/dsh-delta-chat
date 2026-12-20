import assert from 'node:assert/strict'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { decodeFaceTags } = await import('../lib/face-text.js')
const { OukCore } = await import('../lib/core.js')

const quiet = { logger: { warn() {} } }
const received = '<faceType=4,faceId="",ext="eyJ0ZXh0IjoiW+aUtuWIsF0ifQ==">'
const emptyFace = '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">'

test('decodeFaceTags turns QQ face tags into labels', () => {
  assert.equal(decodeFaceTags(received), '[收到]')
  assert.equal(decodeFaceTags(`前${received}后`), '前[收到]后')
  assert.equal(decodeFaceTags(`${emptyFace}\n[image: cat.jpg]`, { hasImage: true }), '[image: cat.jpg]')
  assert.equal(decodeFaceTags(emptyFace), '')
  assert.equal(decodeFaceTags('普通文字'), '普通文字')
})

test('core decodes face tags on new messages and when loading stored history', async () => {
  process.env.DSH_HOME = tempDir('ouk-face-')
  const core = new OukCore(quiet)
  await core.start()
  const seen = []
  core.onMessage((message) => seen.push(message))
  core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c1', name: '小明', isGroup: false },
    sender: { id: 'u1', name: '小明' },
    message: { id: 'm1', text: received, quote: { text: received, author: '小明' } },
  })
  assert.equal(seen[0].message.text, '[收到]')
  assert.equal(seen[0].message.quote.text, '[收到]')
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'legacy', name: '旧会话' })
  conversation.history.push({ role: 'friend', text: received, seq: 1, ts: Date.now() })
  conversation.historySeq = 1
  await core.save()
  await core.stop()

  const again = new OukCore(quiet)
  await again.start()
  const loaded = again.state.conversations[OukCore.conversationKey('loopback', 'legacy')]
  assert.equal(loaded.history[0].text, '[收到]')
  await again.stop()
})
