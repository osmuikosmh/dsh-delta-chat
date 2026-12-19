import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { registerCoreTools } = await import('../lib/tools.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

async function setup() {
  const home = tempDir('ouk-self-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  const owner = core.bindOwner({ adapterId: 'loopback', address: 'boss@x', name: '主人' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'o1', name: '主人', personId: owner.id })
  core.setConversationSession(conversation.key, 'sess-owner')
  const tools = new Map()
  registerCoreTools({ tools: { register: (d) => { tools.set(d.name, d); return () => tools.delete(d.name) } } }, core, {})
  return { core, conversation, tools, exec: { agent: { session: { id: 'sess-owner' } } }, home }
}

test('ouk_self changes name, avatar and persona (owner)', async () => {
  const { core, tools, exec, home } = await setup()
  const self = tools.get('ouk_self')
  assert.equal((await self.execute({ nickname: '小海豚' }, exec)).ok, true)
  assert.equal(core.displayName(), '小海豚')
  const picture = path.join(home, 'pic.png')
  fs.writeFileSync(picture, 'png')
  const synced = []
  core.adapters.get('loopback').adapter.syncAvatar = async (file) => { synced.push(file); return true }
  assert.equal((await self.execute({ avatar: picture }, exec)).ok, true)
  assert.ok(fs.existsSync(path.join(core.root, 'avatar.png')))
  assert.deepEqual(synced, [path.join(core.root, 'avatar.png')])
  const long = '你是一只鲸鱼。'.repeat(40)
  assert.equal((await self.execute({ persona: long }, exec)).ok, true)
  assert.match(await core.readPrompt('persona'), /鲸鱼/)
  const short = await self.execute({ persona: '太短了' }, exec)
  assert.equal(short.ok, false)
  await core.stop()
})

test('ouk_self refuses non-owner sessions', async () => {
  const { core, tools } = await setup()
  const stranger = core.ensureConversation({ adapterId: 'loopback', chatId: 'x1', name: '路人' })
  core.setConversationSession(stranger.key, 'sess-friend')
  const result = await tools.get('ouk_self').execute({ nickname: '坏' }, { agent: { session: { id: 'sess-friend' } } })
  assert.equal(result.ok, false)
  assert.equal(core.displayName(), '大肥鱼')
  await core.stop()
})

test('ouk_evolve notebook: note/show/forget', async () => {
  const { core, tools } = await setup()
  const evolve = tools.get('ouk_evolve')
  assert.match((await evolve.execute({ action: 'show' })).text, /空/)
  await evolve.execute({ action: 'note', text: '对方在忙时只回一句' })
  assert.match((await evolve.execute({ action: 'show' })).text, /只回一句/)
  assert.equal((await evolve.execute({ action: 'note', text: '对方在忙时只回一句' })).text, '这条已经在本子里了。')
  await evolve.execute({ action: 'forget', text: '只回一句' })
  assert.match((await evolve.execute({ action: 'show' })).text, /空/)
  await core.stop()
})

test('ouk_prompt renders the friend and owner system prompts', async () => {
  const { core, tools, exec } = await setup()
  await core.writePrompt('persona', '你是一只鲸鱼。')
  const prompt = tools.get('ouk_prompt')
  const friend = await prompt.execute({ kind: 'friend' }, exec)
  assert.equal(friend.ok, true)
  assert.match(friend.text, /鲸鱼/)
  assert.match(friend.text, /小海豚|大肥鱼/)
  const owner = await prompt.execute({ kind: 'owner' }, exec)
  assert.match(owner.text, /主人/)
  await core.stop()
})
