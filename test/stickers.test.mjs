import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'
import { loopbackAdapter } from './adapters/loopback.mjs'

const { OukCore } = await import('../lib/core.js')
const { registerCoreTools } = await import('../lib/tools.js')
const { addSticker, listStickers, findSticker, removeSticker, stickerFile } = await import('../lib/stickers.js')
const { SYSTEM_RULES, OWNER_RULES } = await import('../lib/persona.js')

const quiet = { logger: { warn() {} } }
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

function fakeCtx() {
  const tools = new Map()
  return {
    tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } },
    toolsMap: tools,
  }
}

async function setup() {
  const home = tempDir('ouk-stickers-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'friend@x', name: '小明' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 't1', name: '小明', personId: person.personId })
  core.setConversationSession(conversation.key, 'sess-1')
  const ctx = fakeCtx()
  registerCoreTools(ctx, core)
  const workspace = path.join(core.personDir(person.personId), 'workspace')
  return { home, core, adapter, person, conversation, ctx, workspace, exec: { agent: { session: { id: 'sess-1' } } } }
}

test('stickers can be saved, searched, deduplicated and removed', async () => {
  const { home, core, workspace } = await setup()
  fs.mkdirSync(path.join(workspace, 'inbox'), { recursive: true })
  const source = path.join(workspace, 'inbox', 'cat.png')
  fs.writeFileSync(source, PNG)

  const added = await addSticker(core, { path: 'inbox/cat.png', workspace, name: '无语猫', tags: ['猫', '无语'], note: '一只猫' })
  assert.equal(added.duplicate, false)
  assert.equal(core.state.stickers.length, 1)
  assert.ok(fs.existsSync(stickerFile(core, added.sticker)))
  assert.equal(listStickers(core, '无语').length, 1)
  assert.equal(listStickers(core, '不存在').length, 0)
  assert.equal(findSticker(core, '无语猫').id, added.sticker.id)

  const duplicate = await addSticker(core, { path: 'inbox/cat.png', workspace, name: '新名字' })
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.sticker.id, added.sticker.id)
  assert.equal(duplicate.sticker.name, '新名字')
  assert.equal(core.state.stickers.length, 1)

  const removed = await removeSticker(core, added.sticker.id)
  assert.equal(removed.id, added.sticker.id)
  assert.equal(core.state.stickers.length, 0)
  assert.equal(fs.existsSync(stickerFile(core, added.sticker)), false)

  await core.stop()
  const restarted = new OukCore(quiet)
  process.env.DSH_HOME = home
  await restarted.start()
  assert.equal(restarted.state.stickers.length, 0)
  await restarted.stop()
})

test('sticker save rejects files outside the workspace and non-images', async () => {
  const { core, workspace } = await setup()
  fs.mkdirSync(workspace, { recursive: true })
  const outside = path.join(core.root, 'outside.png')
  fs.writeFileSync(outside, PNG)
  await assert.rejects(() => addSticker(core, { path: outside, workspace, name: 'outside' }), /只能收藏自己工作区/)
  const text = path.join(workspace, 'note.txt')
  fs.writeFileSync(text, 'not an image')
  await assert.rejects(() => addSticker(core, { path: 'note.txt', workspace, name: 'text' }), /只支持/)
  assert.equal(core.state.stickers.length, 0)
  await core.stop()
})

test('ouk_sticker saves, lists, sends and removes a sticker', async () => {
  const { core, adapter, conversation, ctx, workspace, exec } = await setup()
  fs.mkdirSync(path.join(workspace, 'inbox'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'inbox', 'meme.png'), PNG)
  const sticker = ctx.toolsMap.get('ouk_sticker')
  assert.ok(sticker)

  const saved = await sticker.execute({ action: 'save', path: 'inbox/meme.png', name: '无语猫', tags: ['猫', '无语'] }, exec)
  assert.equal(saved.ok, true)
  assert.match(saved.text, /Saved sticker/)
  assert.equal(core.state.stickers.length, 1)
  const id = core.state.stickers[0].id

  const listed = await sticker.execute({ action: 'list', query: '无语' }, exec)
  assert.equal(listed.ok, true)
  assert.match(listed.text, /无语猫/)
  assert.match(listed.text, new RegExp(id))

  const sent = await sticker.execute({ action: 'send', id, caption: '哼' }, exec)
  assert.equal(sent.ok, true)
  assert.equal(adapter.files.length, 1)
  assert.equal(adapter.files[0].chatId, conversation.chatId)
  assert.equal(adapter.files[0].caption, '哼')
  assert.equal(adapter.files[0].path, stickerFile(core, core.state.stickers[0]))

  const removed = await sticker.execute({ action: 'remove', id }, exec)
  assert.equal(removed.ok, true)
  assert.equal(core.state.stickers.length, 0)
  assert.equal(adapter.files.length, 1)
  await core.stop()
})


test('both chat prompts mention the sticker tool', () => {
  assert.match(SYSTEM_RULES, /ouk_sticker action="save"/)
  assert.match(OWNER_RULES, /ouk_sticker action="save"/)
})
