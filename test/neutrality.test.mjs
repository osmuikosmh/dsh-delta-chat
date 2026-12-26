import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { friendPrompt } = await import('../lib/persona.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

const DELTA_WORDS = /delta|chatmail|dcaccount|vcard/i

test('friend prompt names the transport it is actually on', () => {
  const chat = { name: '小红', memory: '', isGroup: false, history: [], mood: '' }
  const prompt = friendPrompt({ chat, items: [{ text: '在吗', name: '小红' }], transport: 'Signal' })
  assert.match(prompt, /You are on Signal/)
  assert.doesNotMatch(prompt, DELTA_WORDS)
})

test('friend prompt keeps a long quoted chat record readable', () => {
  const chat = { name: '周末群', memory: '', isGroup: true, history: [], mood: '', senderName: '甲' }
  const chatRecord = [
  '[群聊的聊天记录]',
  `甲: ${'这是一段很长的前文内容，用来说明引用聊天记录不应该只显示开头的一小段。'.repeat(3)}`,
  '乙: 中间还有一句补充说明',
  '乙: 最后的关键一句不能被截断',
].join('\n')
  const prompt = friendPrompt({
    chat,
    items: [{ name: '甲', text: '@bot 事实上', addressed: true, quote: { author: '甲', text: chatRecord } }],
  })
  assert.match(prompt, /quoting 甲: \[群聊的聊天记录\]/)
  assert.match(prompt, /最后的关键一句不能被截断/)
  assert.match(prompt, /甲: 这是一段很长的前文内容/)
})

test('core exposes the adapter label and no delta words leak into its status', async () => {
  const home = tempDir('ouk-neutral-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const adapter = { ...loopbackAdapter(), displayName: 'Loopback 测试线' }
  await core.attachAdapter(adapter)
  assert.equal(core.adapterLabel('loopback'), 'Loopback 测试线')
  assert.equal(core.adapterLabel('missing'), 'a messenger')
  const brief = core.transportBrief()
  assert.match(brief.label, /Loopback/)
  assert.doesNotMatch(brief.label, DELTA_WORDS)
})
