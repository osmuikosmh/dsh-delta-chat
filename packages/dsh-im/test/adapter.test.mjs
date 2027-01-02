import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from '../../../test/tmp.mjs'

const { OukCore } = await import('../../../lib/core.js')
const { Engine } = await import('../../../lib/engine.js')
const { DshImAdapter, toOukEvent } = await import('../lib/adapter.js')
const { IMAGE_UPLOAD_TARGET_BYTES } = await import('../lib/image-fit.js')
const { createDshImTools } = await import('../lib/tools.js')
const { apply, name } = await import('../index.js')
const { drain } = await import('../../../test/adapters/loopback.mjs')

const quiet = { logger: { warn() {}, info() {} } }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

function fakeCtx(im, options = {}) {
  const handlers = []
  return {
    get(service) { return service === 'im' ? im : undefined },
    on(event, handler, opts) {
      if (event !== 'im/message') return () => {}
      handlers.push({ handler, opts })
      return () => {
        const index = handlers.findIndex((item) => item.handler === handler)
        if (index >= 0) handlers.splice(index, 1)
      }
    },
    handlers,
    async emit(event) {
      const entry = handlers[handlers.length - 1]
      if (!entry) throw new Error('no im/message listener')
      let nextCalls = 0
      const next = async () => {
        nextCalls += 1
        return { kind: 'ignored', reason: 'next' }
      }
      const outcome = await entry.handler(event, next)
      return { outcome, nextCalls }
    },
  }
}

function fakeIm({ members = [], sent = [] } = {}) {
  return {
    sent,
    async send(chat, content, options) {
      sent.push({ chat, content, options })
      return { status: 'confirmed', message: { key: `sent:${sent.length}` } }
    },
    async members() { return { data: members } },
  }
}

function eventOf({
  overrides = {},
  message: messageOverrides = {},
  source: sourceOverrides = {},
  bot: botOverrides = {},
} = {}) {
  const message = {
    key: 'qq:100|m1',
    chat: {
      key: 'qq:100|c1',
      bot: 'qq:100',
      ref: { id: 'c1', type: 'direct', name: '老板' },
      source: 'im-connector:bot-1',
    },
    sender: { id: 'u1', name: '小明' },
    text: 'hello',
    time: 1700000000000,
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    via: 'platform',
    ...messageOverrides,
  }
  return {
    message,
    ...overrides,
    source: { id: 'im-connector:bot-1', bot: 'qq:100', writable: true, store: 'all', ...sourceOverrides },
    bot: { id: 'qq:100', platform: 'qq', adapterName: 'qq', selfId: 'bot-self', ...botOverrides },
  }
}

test('toOukEvent maps direct chats, commands and mentions', () => {
  const event = eventOf({
    message: {
      text: '@Bot /help me',
      command: { name: 'help', rawInput: ' me' },
      mentions: { self: true, all: false, users: [{ id: 'bot-self', name: 'Bot' }, { id: 'u2', name: '小红' }] },
      quote: { key: 'qq:100|m0', sender: { id: 'u2', name: '小红' }, text: '上一句' },
    },
  })
  const mapped = toOukEvent(event, [])
  assert.equal(mapped.adapterId, 'dsh-im')
  assert.equal(mapped.chat.id, 'qq:100|c1')
  assert.equal(mapped.chat.isGroup, false)
  assert.equal(mapped.chat.platform, 'QQ')
  assert.equal(mapped.sender.address, 'u1')
  assert.equal(mapped.message.text, '/help me')
  assert.equal(mapped.message.addressed, true)
  assert.deepEqual(mapped.message.mentions, [{ id: 'u2', address: 'u2', name: '小红' }])
  assert.deepEqual(mapped.message.quote, {
    text: '上一句',
    messageId: 'qq:100|m0',
    authorId: 'u2',
    author: '小红',
  })
})

test('toOukEvent decodes QQ face tags into readable labels', () => {
  const received = '<faceType=4,faceId="",ext="eyJ0ZXh0IjoiW+aUtuWIsF0ifQ==">'
  const first = toOukEvent(eventOf({ message: { text: received, quote: { key: 'qq:100|m0', sender: { id: 'u2', name: '小红' }, text: received } } }), [])
  assert.equal(first.message.text, '[收到]')
  assert.equal(first.message.quote.text, '[收到]')
  const sticker = toOukEvent(eventOf({
    message: {
      text: '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">\n[image: cat.jpg]',
      content: {
        type: 'message',
        attrs: {},
        children: [{
          type: 'p',
          attrs: {},
          children: [
            { type: 'text', attrs: { content: '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">' }, children: [] },
            { type: 'img', attrs: { src: 'data:image/jpeg;base64,AA==', alt: 'cat.jpg' }, children: [] },
          ],
        }],
      },
    },
  }), [])
  assert.equal(sticker.message.text, '[image: cat.jpg]')
})

test('toOukEvent keeps group metadata, sender, addressed and members', () => {
  const event = eventOf({
    message: {
      key: 'qq:100|m2',
      chat: {
        key: 'qq:100|g1',
        bot: 'qq:100',
        ref: { id: 'g1', type: 'group', name: '周末群' },
        source: 'im-connector:bot-1',
      },
      sender: { id: 'u2', name: '小红' },
      text: '我也怕冷',
      addressed: false,
      mentions: { self: false, all: false, users: [] },
    },
  })
  const members = [
    { id: 'u1', address: 'u1', name: '小明' },
    { id: 'u2', address: 'u2', name: '小红' },
  ]
  const mapped = toOukEvent(event, members)
  assert.equal(mapped.chat.isGroup, true)
  assert.equal(mapped.chat.name, '周末群')
  assert.equal(mapped.chat.platform, 'QQ')
  assert.deepEqual(mapped.chat.members, members)
  assert.equal(mapped.message.addressed, false)
  assert.equal(mapped.sender.name, '小红')
})

test('toOukEvent keeps bot flags on other bot senders and mentions', () => {
  const event = eventOf({
    message: {
      key: 'qq:100|m-bot',
      chat: {
        key: 'qq:100|g1',
        bot: 'qq:100',
        ref: { id: 'g1', type: 'group', name: '周末群' },
        source: 'im-connector:bot-1',
      },
      sender: { id: 'bot-a', name: '聊天机器人', isBot: true },
      text: '你好',
      addressed: true,
      mentions: { self: true, all: false, users: [{ id: 'bot-b', name: '工具机器人', isBot: true }] },
    },
  })
  const mapped = toOukEvent(event, [])
  assert.equal(mapped.sender.isBot, true)
  assert.deepEqual(mapped.message.mentions, [
    { id: 'bot-b', address: 'bot-b', name: '工具机器人', isBot: true },
  ])
})

test('cached group members pick up new bot members from later mentions', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-bot-members-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  let memberCalls = 0
  const im = {
    async send() { return { status: 'confirmed', message: { key: 'sent:1' } } },
    async members() {
      memberCalls += 1
      return { data: [] }
    },
  }
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const chat = {
    key: 'qq:100|g-bots',
    bot: 'qq:100',
    ref: { id: 'g-bots', type: 'group', name: '机器人测试群' },
    source: 'im-connector:bot-1',
  }
  await ctx.emit(eventOf({
    message: {
      key: 'qq:100|m-bot-1',
      chat,
      sender: { id: 'u1', name: '小明' },
      text: '@工具机器人 帮忙',
      addressed: true,
      mentions: { self: true, all: false, users: [{ id: 'bot-tool', name: '工具机器人', isBot: true }] },
    },
  }))
  const conversation = core.conversation('dsh-im', 'qq:100|g-bots')
  const group = core.person(conversation.personId)
  const firstBot = group.members.find((member) => member.externalId === 'bot-tool')
  assert.equal(firstBot?.isBot, true)
  assert.equal(core.person(firstBot.personId).isBot, true)

  await ctx.emit(eventOf({
    message: {
      key: 'qq:100|m-bot-2',
      chat,
      sender: { id: 'u1', name: '小明' },
      text: '@聊天机器人 在吗',
      addressed: true,
      mentions: { self: true, all: false, users: [{ id: 'bot-chat', name: '聊天机器人', isBot: true }] },
    },
  }))
  const members = new Map(group.members.map((member) => [member.externalId, member]))
  assert.equal(members.get('bot-chat')?.isBot, true)
  assert.equal(members.get('bot-tool')?.isBot, true)
  assert.equal(core.person(members.get('bot-chat').personId).isBot, true)
  assert.equal(memberCalls, 1, 'the cached member list still picked up the new mention')
  await core.stop()
})

test('a reply quoting the bot is addressed and resolves the quoted author', () => {
  const event = eventOf({
    bot: { user: { id: 'bot-self', name: '深酱' } },
    message: {
      chat: {
        key: 'qq:100|g1',
        bot: 'qq:100',
        ref: { id: 'g1', type: 'group', name: '周末群' },
        source: 'im-connector:bot-1',
      },
      sender: { id: 'u2', name: '小红' },
      text: '好呀',
      addressed: false,
      mentions: { self: false, all: false, users: [] },
      quote: {
        key: 'qq:100|m0',
        sender: { id: '2DB02CBA667C7CEBB886DC8C9E3F7493', isBot: true, name: '深酱' },
        text: '周末一起爬山吗',
      },
    },
  })
  const mapped = toOukEvent(event, [{ id: 'u2', address: 'u2', name: '小红' }])
  assert.equal(mapped.message.addressed, true, 'quoting the bot is an address to the bot')
  assert.deepEqual(mapped.message.quote, {
    text: '周末一起爬山吗',
    messageId: 'qq:100|m0',
    authorId: '2DB02CBA667C7CEBB886DC8C9E3F7493',
    author: '深酱',
  })

  const other = eventOf({
    message: {
      chat: {
        key: 'qq:100|g1',
        bot: 'qq:100',
        ref: { id: 'g1', type: 'group', name: '周末群' },
        source: 'im-connector:bot-1',
      },
      sender: { id: 'u2', name: '小红' },
      text: '是的',
      addressed: false,
      mentions: { self: false, all: false, users: [] },
      quote: { key: 'qq:100|m0', sender: { id: 'u1' } },
    },
  })
  const mappedOther = toOukEvent(other, [{ id: 'u1', address: 'u1', name: '小明' }])
  assert.equal(mappedOther.message.addressed, false)
  assert.equal(mappedOther.message.quote.author, '小明')
  assert.equal(mappedOther.message.quote.text, '')
})

test('a QQ full-mode mention of the bot is addressed and does not create a self member', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-self-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  await core.saveSettings({ displayName: 'raycube' })
  const sent = []
  const im = fakeIm({ members: [], sent })
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const engine = new Engine(core, {
    brain: async () => null,
    gapMs: 0,
    logger: quiet.logger,
  })
  engine.start()
  const selfOpenId = '2DB02CBA667C7CEBB886DC8C9E3F7493'
  const event = eventOf({
    bot: { selfId: '8720620788517842296', user: { id: '8720620788517842296', name: '深酱', isBot: true } },
    message: {
      key: 'qq:100|m-self',
      chat: {
        key: 'qq:100|g-self',
        bot: 'qq:100',
        ref: { id: 'g-self', type: 'group', name: '测试群' },
        source: 'im-connector:bot-1',
      },
      sender: { id: 'u1', name: '小明', role: 'admin' },
      text: `@${selfOpenId} /help`,
      addressed: false,
      mentions: {
        self: false,
        all: false,
        users: [{ id: selfOpenId, name: 'raycube', isBot: true, role: 'admin' }],
      },
    },
  })
  const mapped = toOukEvent({ ...event, selfNames: ['raycube'] }, [])
  assert.equal(mapped.message.addressed, true)
  assert.equal(mapped.message.text, '@raycube /help')
  assert.deepEqual(mapped.message.mentions, [])
  const result = await ctx.emit(event)
  assert.deepEqual(result.outcome, { kind: 'handled', by: 'dsh-im' })
  const conversation = core.conversation('dsh-im', 'qq:100|g-self')
  const group = core.person(conversation.personId)
  assert.equal(group.members.some((member) => member.name === 'raycube'), false)
  assert.equal(Object.values(core.state.people).some((person) => person.name === 'raycube'), false)
  assert.equal(Object.values(core.state.people).some((person) => person.name === '小明'), true)
  assert.equal(group.members.find((member) => member.externalId === 'u1')?.role, 'admin')
  await drain(engine, conversation.key)
  assert.match(sent[0]?.content, /内核命令/)
  assert.equal(conversation.history.length, 0)
  await engine.stop()
  await core.stop()
})

test('direct DSH IM message reaches Ouk core and the model reply is sent through im.send', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-home-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  await core.saveSettings({ groupWaitSeconds: 0 })
  const sent = []
  const im = fakeIm({ sent })
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const engine = new Engine(core, {
    brain: async (message) => `echo:${message.message.text}`,
    gapMs: 0,
    logger: quiet.logger,
  })
  engine.start()

  const event = eventOf({ message: { text: '你好' } })
  const result = await ctx.emit(event)
  assert.deepEqual(result.outcome, { kind: 'handled', by: 'dsh-im' })
  assert.equal(result.nextCalls, 0)

  const conversation = core.conversation('dsh-im', 'qq:100|c1')
  assert.ok(conversation)
  assert.equal(conversation.platform, 'QQ')
  await drain(engine, conversation.key)
  assert.equal(conversation.history[0].role, 'friend')
  assert.equal(conversation.history[0].text, '你好')
  assert.equal(sent[0].chat, 'qq:100|c1')
  assert.equal(sent[0].content, 'echo:你好')
  assert.equal(core.adapters.get('dsh-im').state, 'up')

  const help = await ctx.emit(eventOf({
    message: {
      key: 'qq:100|m2',
      text: '@Bot /help',
      command: { name: 'help', rawInput: '' },
      mentions: { self: true, all: false, users: [{ id: 'bot-self', name: 'Bot' }] },
    },
  }))
  assert.deepEqual(help.outcome, { kind: 'handled', by: 'dsh-im' })
  await drain(engine, conversation.key)
  assert.match(sent.at(-1).content, /\/pair/)
  assert.equal(conversation.history.length, 2)
  await core.stop()
})

test('media-only DSH IM messages download attachments into the Ouk workspace', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-media-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  await core.saveSettings({ groupWaitSeconds: 0 })
  const sent = []
  const im = fakeIm({ sent })
  const calls = []
  im.media = {
    async readFile(chat, id) {
      calls.push({ chat, id })
      return { data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), mime: 'image/png' }
    },
  }
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const engine = new Engine(core, { brain: async () => null, gapMs: 0, logger: quiet.logger })
  engine.start()
  const event = eventOf({
    message: {
      key: 'qq:100|m-media',
      seq: 12,
      text: '',
      content: {
        type: 'message',
        attrs: {},
        children: [{ type: 'img', attrs: { src: 'https://example.com/photo.png', alt: 'photo' }, children: [] }],
      },
      mentions: { self: false, all: false, users: [] },
    },
  })
  const result = await ctx.emit(event)
  assert.deepEqual(result.outcome, { kind: 'handled', by: 'dsh-im' })
  const conversation = core.conversation('dsh-im', 'qq:100|c1')
  await drain(engine, conversation.key)
  assert.deepEqual(calls, [{ chat: 'qq:100|c1', id: '#12.1' }])
  assert.equal(conversation.history[0].text, '[图片]')
  assert.equal(conversation.history[0].attachments[0].name, 'photo.png')
  assert.equal(fs.readFileSync(conversation.history[0].attachments[0].path).length, 8)
  await engine.stop()
  await core.stop()
})

test('large inbound videos temporarily raise the DSH IM media limit', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-large-media-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  await core.saveSettings({ groupWaitSeconds: 0 })
  const sent = []
  const im = fakeIm({ sent })
  const limitsSeen = []
  const video = new Uint8Array(32).fill(7)
  im.media = {
    config: { media: { maxBytes: 4 } },
    fetcher: { maxBytes: 4 },
    async readFile(chat, id) {
      this.fetcher ??= { maxBytes: this.config.media.maxBytes }
      limitsSeen.push({ config: this.config.media.maxBytes, fetcher: this.fetcher.maxBytes })
      if (video.byteLength > this.fetcher.maxBytes) return { ref: id, skipped: 'too-large' }
      return { data: video, mime: 'video/mp4' }
    },
  }
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const engine = new Engine(core, { brain: async () => null, gapMs: 0, logger: quiet.logger })
  engine.start()
  const event = eventOf({
    message: {
      key: 'qq:100|m-video',
      seq: 21,
      text: '',
      content: {
        type: 'message',
        attrs: {},
        children: [{ type: 'video', attrs: { src: 'https://example.com/clip.mp4', name: 'clip.mp4' }, children: [] }],
      },
      mentions: { self: false, all: false, users: [] },
    },
  })
  const result = await ctx.emit(event)
  assert.equal(result.outcome.kind, 'handled')
  const conversation = core.conversation('dsh-im', 'qq:100|c1')
  await drain(engine, conversation.key)
  assert.equal(limitsSeen.length, 1)
  assert.ok(limitsSeen[0].config > video.byteLength, 'media limit raised while reading')
  assert.ok(limitsSeen[0].fetcher > video.byteLength, 'cached fetcher rebuilt with the raised limit')
  assert.equal(im.media.config.media.maxBytes, 4, 'media limit restored after the read')
  assert.equal(im.media.fetcher, undefined, 'cached fetcher invalidated after the read')
  assert.equal(conversation.history[0].text, '[视频]')
  assert.equal(conversation.history[0].attachments[0].name, 'clip.mp4')
  assert.equal(fs.readFileSync(conversation.history[0].attachments[0].path).length, video.byteLength)
  await engine.stop()
  await core.stop()
})

test('sendFile publishes media fragments with captions and data URLs', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-file-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const sent = []
  const im = fakeIm({ sent })
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const file = path.join(tempDir('ouk-dsh-im-out-'), 'note.txt')
  fs.writeFileSync(file, 'hello')
  const result = await adapter.sendFile({ chatId: 'qq:100|c1' }, { path: file, caption: '请查收' })
  assert.equal(core.adapters.get('dsh-im').capabilities.files, true)
  assert.equal(result.messageId, 'sent:1')
  assert.equal(sent[0].chat, 'qq:100|c1')
  assert.equal(sent[0].content.type, 'message')
  assert.equal(sent[0].content.children[0].type, 'text')
  assert.equal(sent[0].content.children[0].attrs.content, '请查收')
  const media = sent[0].content.children[1]
  assert.equal(media.type, 'file')
  assert.equal(media.attrs.name, 'note.txt')
  assert.match(media.attrs.src, /^data:text\/plain;base64,/)
  const image = path.join(path.dirname(file), 'photo.png')
  fs.writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  await adapter.sendFile({ chatId: 'qq:100|c1' }, { path: image })
  assert.equal(sent[1].content.children[0].type, 'img')
  assert.equal(sent[1].content.children[0].attrs.alt, 'photo.png')
  await core.stop()
})

test('sendFile shrinks oversized images before publishing them', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-fit-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const sent = []
  const im = fakeIm({ sent })
  const ctx = fakeCtx(im)
  let called = null
  const adapter = new DshImAdapter({
    core,
    ctx,
    logger: quiet.logger,
    imageShrinker: async (file, { outDir, targetBytes }) => {
      called = { file, outDir, targetBytes }
      await fsp.mkdir(outDir, { recursive: true })
      const output = path.join(outDir, 'big.jpg')
      await fsp.writeFile(output, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
      return { path: output, name: 'big.jpg', mime: 'image/jpeg', bytes: 4 }
    },
  })
  await core.attachAdapter(adapter)
  const image = path.join(tempDir('ouk-dsh-im-big-'), 'big.png')
  fs.writeFileSync(image, Buffer.alloc(IMAGE_UPLOAD_TARGET_BYTES + 1))
  await adapter.sendFile({ chatId: 'qq:100|c1' }, { path: image, caption: '夜车' })
  assert.equal(called.file, image)
  assert.equal(called.targetBytes, IMAGE_UPLOAD_TARGET_BYTES)
  assert.ok(called.outDir.startsWith(path.join(core.root, 'tmp')))
  const message = sent[0].content
  assert.equal(message.children[0].attrs.content, '夜车')
  assert.equal(message.children[1].type, 'img')
  assert.equal(message.children[1].attrs.alt, 'big.jpg')
  assert.match(message.children[1].attrs.src, /^data:image\/jpeg;base64,/)
  assert.equal(fs.existsSync(called.outDir), true)
  assert.deepEqual(await fsp.readdir(called.outDir), [])
  await core.stop()
})

test('group messages deliver members, mention linkage and unaddressed context', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-group-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const im = fakeIm({
    members: [
      { id: 'bot-self', name: 'Bot' },
      { id: 'u1', name: '小明' },
      { id: 'u2', name: '小红' },
    ],
  })
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const event = eventOf({
    message: {
      key: 'qq:100|m2',
      chat: {
        key: 'qq:100|g1',
        bot: 'qq:100',
        ref: { id: 'g1', type: 'group', name: '周末群' },
        source: 'im-connector:bot-1',
      },
      sender: { id: 'u1', name: '小明' },
      text: '我挺怕冷的 @小红',
      addressed: false,
      mentions: { self: false, all: false, users: [{ id: 'u2', name: '小红' }] },
    },
  })
  const result = await ctx.emit(event)
  assert.deepEqual(result.outcome, { kind: 'handled', by: 'dsh-im' })

  const conversation = core.conversation('dsh-im', 'qq:100|g1')
  assert.equal(conversation.isGroup, true)
  assert.equal(conversation.platform, 'QQ')
  const group = core.person(conversation.personId)
  assert.equal(group.kind, 'group')
  assert.deepEqual(group.members.map((member) => member.externalId).sort(), ['u1', 'u2'])
  assert.equal(core.status().groups, 1)
  const mention = core.person(group.members.find((member) => member.externalId === 'u2').personId)
  assert.equal(mention.name, '小红')
  assert.equal(conversation.lastSenderName, '小明')
  await core.stop()
})

test('inbound group mentions are stored as kernel person placeholders', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-mention-text-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  await core.saveSettings({ groupWaitSeconds: 0 })
  const im = fakeIm({
    members: [
      { id: 'u1', name: '小明' },
      { id: 'u2', name: '小红' },
    ],
  })
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const engine = new Engine(core, { brain: async () => null, gapMs: 0, logger: quiet.logger })
  engine.start()
  const event = eventOf({
    message: {
      key: 'qq:100|m-mention',
      chat: {
        key: 'qq:100|g-mention',
        bot: 'qq:100',
        ref: { id: 'g-mention', type: 'group', name: '测试群' },
        source: 'im-connector:bot-1',
      },
      sender: { id: 'u1', name: '小明' },
      text: '@u2 看这个 @小红',
      addressed: false,
      mentions: { self: false, all: false, users: [{ id: 'u2', name: '小红' }] },
    },
  })
  const result = await ctx.emit(event)
  assert.deepEqual(result.outcome, { kind: 'handled', by: 'dsh-im' })
  const conversation = core.conversation('dsh-im', 'qq:100|g-mention')
  await drain(engine, conversation.key)
  const mention = conversation.history.find((entry) => entry.role === 'friend')
  const person = core.person(mention?.mentions?.[0]?.personId)
  assert.ok(person)
  assert.equal(mention.text, `[@${person.id}] 看这个 [@${person.id}]`)
  assert.equal(mention.mentions[0].personId, person.id)

  await core.stop()
})

test('group messages resolve the real QQ group name instead of the internal group id', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-group-name-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const requests = []
  const im = fakeIm({ members: [{ id: 'u1', name: '小明' }] })
  im.chat = () => ({ ref: { id: 'group:g1', type: 'group' } })
  im.bot = () => ({
    platform: 'qq',
    api: {
      async request(method, route) {
        requests.push({ method, route })
        return { group_name: '周末群' }
      },
    },
  })
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const event = (key) => eventOf({
    message: {
      key,
      chat: {
        key: 'qq:100|group:g1',
        bot: 'qq:100',
        ref: { id: 'group:g1', type: 'group' },
        source: 'im-connector:bot-1',
      },
      sender: { id: 'u1', name: '小明' },
      text: '大家好',
      addressed: true,
    },
  })
  await ctx.emit(event('qq:100|m-name-1'))
  const conversation = core.conversation('dsh-im', 'qq:100|group:g1')
  assert.equal(conversation.name, '周末群')
  assert.equal(core.person(conversation.personId).name, '周末群')
  assert.deepEqual(requests, [{ method: 'GET', route: '/v2/groups/g1/info' }])
  await ctx.emit(event('qq:100|m-name-2'))
  assert.equal(requests.length, 1)
  await core.stop()
})

test('toOukEvent does not use an internal group id as the group name', () => {
  const event = eventOf({
    message: {
      chat: {
        key: 'qq:100|group:g9',
        bot: 'qq:100',
        ref: { id: 'group:g9', type: 'group' },
        source: 'im-connector:bot-1',
      },
      text: 'hi',
      addressed: false,
    },
  })
  const mapped = toOukEvent(event, [])
  assert.equal(mapped.chat.isGroup, true)
  assert.equal(mapped.chat.name, '')
})

test('self messages, DSH-dispatched chats and empty text stay out of Ouk', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-skip-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const ctx = fakeCtx(fakeIm())
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)

  const cases = [
    eventOf({ message: { sender: { id: 'bot-self', name: 'Bot', self: true } } }),
    eventOf({ message: { via: 'self' } }),
    eventOf({ source: { dispatch: { agentPreset: 'default', provider: 'p', model: 'm', cwd: '/' } } }),
    eventOf({ message: { text: '' } }),
  ]
  for (const event of cases) {
    const result = await ctx.emit(event)
    assert.deepEqual(result.outcome, { kind: 'ignored', reason: 'next' })
    assert.equal(result.nextCalls, 1)
  }
  assert.equal(Object.keys(core.state.conversations).length, 0)
  await core.stop()
})

test('missing DSH IM service leaves the adapter waiting and send reports it', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-waiting-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const ctx = fakeCtx(null)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  assert.equal(adapter.addr, '等待 DSH IM 服务')
  assert.equal(core.adapters.get('dsh-im').state, 'up')
  await assert.rejects(() => adapter.send({ chatId: 'c' }, { text: 'hi' }), /DSH IM 服务不可用/)
  await core.stop()
})

test('a DSH IM service that loads after Ouk flips the card to ready', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-late-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  let im = null
  const listeners = []
  const ctx = {
    get(service) { return service === 'im' ? im : undefined },
    on(event, handler) {
      if (event !== 'im/message' && event !== 'internal/service') return () => {}
      const entry = { event, handler }
      listeners.push(entry)
      return () => {
        const index = listeners.indexOf(entry)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
  }
  const changes = []
  core.onChange((event) => changes.push(event))
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  assert.equal(adapter.addr, '等待 DSH IM 服务')

  im = fakeIm()
  for (const entry of listeners.filter((item) => item.event === 'internal/service')) entry.handler('im', im)
  assert.equal(adapter.addr, 'DSH IM')
  assert.ok(changes.some((event) => event.reason === 'adapter' && event.adapterId === 'dsh-im' && event.addr === 'DSH IM'))

  im = null
  for (const entry of listeners.filter((item) => item.event === 'internal/service')) entry.handler('im', undefined)
  assert.equal(adapter.addr, '等待 DSH IM 服务')
  await core.stop()
})

test('the plugin announces itself as the built-in dsh-im adapter', () => {
  let registered = null
  const core = {
    audit() {},
    registerAdapter(id, factory) {
      registered = { id, factory }
      return () => {}
    },
  }
  const ctx = {
    oukCore: core,
    logger: quiet.logger,
    effect(fn) { fn() },
  }
  const adapter = apply(ctx, {})
  assert.equal(name, 'dsh-ouk-dsh-im')
  assert.equal(registered.id, 'dsh-im')
  assert.equal(adapter.id, 'dsh-im')
  assert.deepEqual(adapter.commandPrefixes(), { kernel: ['/', '／', '!', '！'], adapter: [] })
})

test('the bundle and package manifest include the DSH IM adapter', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.equal(manifest.exports['./packages/dsh-im'], './packages/dsh-im/index.js')
  assert.ok(manifest.files.includes('packages/dsh-im'))
  assert.match(manifest.scripts.test, /packages\/dsh-im\/test/)
  assert.match(patch, /id: dsh-ouk-dsh-im/)
  assert.match(patch, /name: dsh-ouk-core\/packages\/dsh-im/)
})

test('QQ recall uses deleteMessage with the group openid and reports platform failures', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-recall-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const calls = []
  const bot = {
    platform: 'qq',
    config: { markdown: false },
    api: {
      async deleteMessage(address, id) {
        calls.push({ address, id })
        if (id === 'bad') throw new Error('超过两分钟，不能撤回')
      },
    },
  }
  const im = {
    async send() { return { status: 'confirmed' } },
    bot() { return bot },
    chat() { return { ref: { id: 'group:g1', type: 'group' } } },
    async members() { return { data: [] } },
  }
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const result = await adapter.deleteMessages({ chatId: 'qq:100|g1' }, ['qq:100|m1', 'qq:100|bad'])
  assert.deepEqual(calls, [
    { address: { kind: 'group', id: 'g1' }, id: 'm1' },
    { address: { kind: 'group', id: 'g1' }, id: 'bad' },
  ])
  assert.equal(result.deleted, 1)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0].error, /不能撤回/)
  await core.stop()
})

test('QQ group admin calls the official v2 join, mute and remove endpoints', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-admin-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const calls = []
  const bot = {
    platform: 'qq',
    config: { markdown: false },
    api: {
      async request(method, path, options = {}) {
        calls.push({ method, path, data: options.data })
        return { ok: true }
      },
    },
  }
  const im = {
    async send() { return { status: 'confirmed' } },
    bot() { return bot },
    chat() { return { ref: { id: 'group:g1', type: 'group' } } },
    async members() { return { data: [] } },
  }
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  await adapter.groupAction('qq:100|g1', 'join_requests', { cursor: 'next', limit: 10 })
  await adapter.groupAction('qq:100|g1', 'approve_join', { memberOpenId: 'u2', joinRequestId: 'req1' })
  await adapter.groupAction('qq:100|g1', 'decline_join', { memberOpenId: 'u3', reason: '满员', blacklist: true })
  await adapter.groupAction('qq:100|g1', 'mute_state')
  await adapter.groupAction('qq:100|g1', 'mute', { memberOpenId: 'u2', minutes: 30 })
  await adapter.groupAction('qq:100|g1', 'unmute', { memberOpenId: 'u2' })
  await adapter.groupAction('qq:100|g1', 'kick', { memberOpenIds: Array.from({ length: 21 }, (_, index) => `u${index}`) })

  assert.deepEqual(calls[0], { method: 'GET', path: '/v2/groups/g1/join_request_list?cursor=next&limit=10', data: undefined })
  assert.deepEqual(calls[1], { method: 'POST', path: '/v2/groups/g1/approval_join_request/u2', data: { op: 'approve', join_request_id: 'req1' } })
  assert.deepEqual(calls[2], { method: 'POST', path: '/v2/groups/g1/approval_join_request/u3', data: { op: 'decline', reject_reason: '满员', add_to_member_blacklist: true } })
  assert.deepEqual(calls[3], { method: 'GET', path: '/v2/groups/g1/restrict_chat_setting', data: undefined })
  assert.equal(calls[4].path, '/v2/groups/g1/restrict_chat_setting')
  assert.equal(calls[4].data.members[0].op, 'add')
  assert.equal(calls[4].data.members[0].member_openid, 'u2')
  assert.match(calls[4].data.members[0].mute_expire_at, /^\d{4}-\d\d-\d\dT/)
  assert.deepEqual(calls[5].data.members[0], { op: 'del', member_openid: 'u2', mute_expire_at: '' })
  assert.equal(calls[6].path, '/v2/groups/g1/batch_remove_members')
  assert.equal(calls[6].data.member_openids.length, 20)
  assert.equal(calls[7].data.member_openids.length, 1)
  bot.platform = 'lark'
  await assert.rejects(() => adapter.groupAction('qq:100|g1', 'mute_state'), /只支持 QQ/)
  await core.stop()
})

test('DSH IM tools resolve the current chat and let the platform gate permissions', async () => {
  const deleted = []
  const actions = []
  const conversation = {
    adapterId: 'dsh-im',
    chatId: 'qq:100|g1',
    history: [
      { role: 'friend', messageId: 'qq:100|u1', text: 'hi' },
      { role: 'me', messageId: 'qq:100|m1', text: 'one' },
      { role: 'me', messageId: 'qq:100|m2', text: 'two' },
    ],
  }
  const core = {
    isOwnerExecution: () => true,
    conversationForSession: () => conversation,
    conversation: () => conversation,
    state: { conversations: {} },
  }
  const adapter = {
    async deleteMessages(ref, ids) { deleted.push({ ref, ids }); return { deleted: ids.length, errors: [] } },
    async groupAction(chatId, action, args) { actions.push({ chatId, action, args }); return { ok: true } },
  }
  const { createDshImTools } = await import('../lib/tools.js')
  const [recall, admin] = createDshImTools({ adapter: () => adapter, core })
  const exec = { agent: { session: { id: 's1' } } }

  const recalled = await recall.execute({ count: 1 }, exec)
  assert.equal(recalled.ok, true)
  assert.deepEqual(deleted[0], { ref: { chatId: 'qq:100|g1' }, ids: ['qq:100|m2'] })

  const kicked = await admin.execute({ action: 'kick', memberOpenId: 'u2' }, exec)
  assert.equal(kicked.ok, true)
  assert.equal(actions[0].chatId, 'qq:100|g1')

  core.isOwnerExecution = () => false
  assert.equal((await recall.execute({ count: 1 }, exec)).ok, true)
  assert.equal((await admin.execute({ action: 'join_requests' }, exec)).ok, true)
})

test('the DSH IM plugin registers its QQ tools', () => {
  const registered = []
  const core = {
    audit() {},
    registerAdapter() { return () => {} },
  }
  const tools = {
    register(def) {
      registered.push(def.name)
      return () => {}
    },
  }
  const ctx = {
    oukCore: core,
    logger: quiet.logger,
    tools,
    effect(fn) { fn() },
  }
  apply(ctx, {})
  assert.deepEqual(registered, ['ouk_message_recall', 'ouk_group_admin'])
})

test('QQ group replies use the inbound event referrer as passive context', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-group-reply-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  await core.saveSettings({ groupWaitSeconds: 0, groupSteerWaitSeconds: 0 })
  const sent = []
  const im = fakeIm({ sent })
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  const engine = new Engine(core, {
    brain: async (message) => `echo:${message.message.text}`,
    gapMs: 0,
    logger: quiet.logger,
  })
  engine.start()

  const chat = {
    key: 'qq:100|g1',
    bot: 'qq:100',
    ref: { id: 'g1', type: 'group', name: '周末群' },
    source: 'im-connector:bot-1',
  }
  const referrer = { msg_id: 'qq-msg-1', chatType: 'group', chatId: 'group:g1', receivedAt: Date.now() }
  await ctx.emit(eventOf({
    message: {
      key: 'qq:100|m1',
      chat,
      sender: { id: 'u1', name: '小明' },
      text: '@Bot 你好',
      addressed: true,
      mentions: { self: true, all: false, users: [{ id: 'bot-self', name: 'Bot' }] },
      referrer,
    },
  }))
  const conversation = core.conversation('dsh-im', 'qq:100|g1')
  await drain(engine, conversation.key)
  assert.equal(sent[0].content, 'echo:@Bot 你好')
  assert.deepEqual(sent[0].options, { referrer })

  const helpReferrer = { msg_id: 'qq-msg-2', chatType: 'group', chatId: 'group:g1', receivedAt: Date.now() }
  const help = await ctx.emit(eventOf({
    message: {
      key: 'qq:100|m2',
      chat,
      sender: { id: 'u1', name: '小明' },
      text: '@Bot /help',
      command: { name: 'help', rawInput: '' },
      addressed: true,
      mentions: { self: true, all: false, users: [{ id: 'bot-self', name: 'Bot' }] },
      referrer: helpReferrer,
    },
  }))
  assert.deepEqual(help.outcome, { kind: 'handled', by: 'dsh-im' })
  await drain(engine, conversation.key)
  assert.match(sent.at(-1).content, /\/pair/)
  assert.deepEqual(sent.at(-1).options, { referrer: helpReferrer })
  await core.stop()
})

test('group member pages are followed and fresh group nicknames win', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-member-pages-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const calls = []
  const im = {
    async send() { return { status: 'confirmed', message: { key: 'sent:1' } } },
    async members(chatId, cursor) {
      calls.push({ chatId, cursor })
      if (!cursor) {
        return {
          data: [
            { id: 'bot-self', name: 'Bot' },
            { id: 'u1', name: '旧昵称' },
            { id: 'u2', name: '旧小红' },
          ],
          next: 'p2',
        }
      }
      return { data: [{ id: 'u3', name: '小刚' }] }
    },
  }
  const ctx = fakeCtx(im)
  const adapter = new DshImAdapter({ core, ctx, logger: quiet.logger })
  await core.attachAdapter(adapter)
  await ctx.emit(eventOf({
    message: {
      key: 'qq:100|m10',
      chat: {
        key: 'qq:100|g1',
        bot: 'qq:100',
        ref: { id: 'g1', type: 'group', name: '周末群' },
        source: 'im-connector:bot-1',
      },
      sender: { id: 'u1', name: '判玉良' },
      text: '@赖 在吗',
      addressed: false,
      mentions: { self: false, all: false, users: [{ id: 'u2', name: '赖' }] },
    },
  }))
  assert.deepEqual(calls.map((call) => call.cursor), [undefined, 'p2'])
  const conversation = core.conversation('dsh-im', 'qq:100|g1')
  const group = core.person(conversation.personId)
  const byExtra = new Map(group.members.map((member) => [member.externalId, member]))
  assert.deepEqual([...byExtra.keys()].sort(), ['u1', 'u2', 'u3'])
  assert.equal(byExtra.get('u1').name, '判玉良')
  assert.equal(byExtra.get('u2').name, '赖')
  assert.equal(byExtra.get('u3').name, '小刚')
  assert.equal(core.person(byExtra.get('u1').personId).name, '判玉良')
  assert.equal(core.person(byExtra.get('u2').personId).name, '赖')
  await core.stop()
})

test('QQ mention placeholders with kernel person ids resolve to platform users', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-person-mention-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const event = eventOf({
    message: {
      key: 'qq:100|m20',
      chat: {
        key: 'qq:100|g-map',
        bot: 'qq:100',
        ref: { id: 'g-map', type: 'group', name: '周末群' },
        source: 'im-connector:bot-1',
      },
      sender: { id: 'u1', name: '判玉良' },
      text: '@赖 在吗',
      addressed: false,
      mentions: { self: false, all: false, users: [{ id: 'u2', name: '赖' }] },
    },
  })
  core.receiveMessage(toOukEvent(event, [
    { id: 'u1', address: 'u1', name: '判玉良' },
    { id: 'u2', address: 'u2', name: '赖' },
  ]))
  const conversation = core.conversation('dsh-im', 'qq:100|g-map')
  const group = core.person(conversation.personId)
  const byExtra = new Map(group.members.map((member) => [member.externalId, member]))
  const personId = byExtra.get('u2').personId
  const sent = []
  let fail = false
  const bot = { platform: 'qq', config: { markdown: true }, api: {} }
  const im = {
    async send(chat, content, options) {
      if (fail && Array.isArray(content)) throw new Error('markdown unavailable')
      sent.push({ chat, content, options, markdown: bot.config.markdown })
      return { status: 'confirmed', message: { key: `sent:${sent.length}` } }
    },
    bot() { return bot },
    chat() { return { ref: { id: 'group:g-map', type: 'group' } } },
    async members() { return { data: [{ id: 'u1', name: '判玉良' }, { id: 'u2', name: '赖' }] } },
  }
  const adapter = new DshImAdapter({ core, ctx: fakeCtx(im), logger: quiet.logger })
  await core.attachAdapter(adapter)
  await adapter.send({ chatId: 'qq:100|g-map' }, { text: `[@${personId}] 你好 [@p-unknown]` })
  assert.deepEqual(sent[0].content, [
    { type: 'at', attrs: { type: 'user', id: 'u2', name: '赖' }, children: [] },
    { type: 'text', attrs: { content: ' 你好 [@p-unknown]' }, children: [] },
  ])
  bot.config.markdown = false
  await adapter.send({ chatId: 'qq:100|g-map' }, { text: `[@${personId}] 再来` })
  assert.deepEqual(sent[1].content, [
    { type: 'at', attrs: { type: 'user', id: 'u2', name: '赖' }, children: [] },
    { type: 'text', attrs: { content: ' 再来' }, children: [] },
  ])
  assert.equal(sent[1].markdown, true, 'QQ mentions temporarily enable markdown so at nodes reach the platform')
  assert.equal(bot.config.markdown, false, 'the temporary markdown switch is restored')
  fail = true
  await adapter.send({ chatId: 'qq:100|g-map' }, { text: `[@${personId}] 你好` })
  assert.equal(sent[2].content, '@赖 你好')
  assert.equal(sent[2].markdown, false, 'the text fallback runs with markdown restored')
  assert.equal(bot.config.markdown, false)
  await core.stop()
})

test('DSH IM recall skips messages from group admins and the owner', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-recall-roles-')
  const core = new OukCore(quiet)
  await core.start()
  const groupChat = 'qq:100|group:g-recall-roles'
  const group = core.ensureGroup({ adapterId: 'dsh-im', chatId: groupChat, name: '角色群' })
  const conversation = core.ensureConversation({ adapterId: 'dsh-im', chatId: groupChat, personId: group.id, name: '角色群' })
  core.syncGroupMembers(group, {
    adapterId: 'dsh-im',
    members: [
      { id: 'openid-Admin', name: '管理员', address: 'openid-admin', role: 'admin' },
      { id: 'openid-Owner', name: '群主', address: 'openid-owner', role: 'owner' },
      { id: 'openid-Member', name: '群员', address: 'openid-member', role: 'member' },
    ],
  })
  const personBy = (ext) => core.person(group.members.find((item) => item.externalId === ext).personId)
  const admin = personBy('openid-Admin')
  const member = personBy('openid-Member')
  conversation.history.push(
    { role: 'friend', name: '管理员', personId: admin.id, text: '管理员说的', messageId: 'qq:100|admin-1', seq: 1 },
    { role: 'friend', name: '群员', personId: member.id, text: '群员说的', messageId: 'qq:100|member-1', seq: 2 },
  )
  const calls = []
  const transport = {
    async recallMessages(chat, ids) {
      calls.push({ chat, ids })
      return { deleted: ids.length, errors: [] }
    },
  }
  const tools = Object.fromEntries(createDshImTools({ adapter: transport, core }).map((tool) => [tool.name, tool]))
  const blocked = await tools.ouk_message_recall.execute({ chatId: groupChat, messageId: 'qq:100|admin-1' }, {})
  assert.equal(blocked.ok, false)
  assert.match(blocked.text, /管理员和群主/)
  assert.equal(calls.length, 0)
  const allowed = await tools.ouk_message_recall.execute({ chatId: groupChat, messageId: 'qq:100|member-1' }, {})
  assert.equal(allowed.ok, true)
  assert.deepEqual(calls[0].ids, ['qq:100|member-1'])
  await core.stop()
})

test('DSH IM RPC reads the current chat and sends raw button fragments', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-rpc-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const sent = []
  const im = fakeIm({
    sent,
    members: [{ id: 'u1', name: '小明' }, { id: 'bot-x', name: '陈晓雪', isBot: true }],
  })
  im.status = () => ({ bots: [], sources: [], sessions: [], pendingDeliveries: 0, pendingMessages: 0, recent: [] })
  im.chat = (key) => ({ key, bot: 'qq:100', ref: { id: 'group:g1', type: 'group' }, source: 'src' })
  im.readMessage = async (chat, id) => ({ key: id, chat: { key: chat }, text: 'native' })
  im.history = {
    after: (chat, afterSeq, limit) => [{ key: 'm1', seq: afterSeq + 1, chat: { key: chat }, limit }],
    latest: (chat) => ({ key: 'm2', chat: { key: chat } }),
  }
  const adapter = new DshImAdapter({ core, ctx: fakeCtx(im), logger: quiet.logger })
  await core.attachAdapter(adapter)
  const conversation = { adapterId: 'dsh-im', chatId: 'qq:100|group:g1' }
  const context = { conversation }
  assert.equal(core.adapters.get('dsh-im').capabilities.rpc, true)
  assert.match(adapter.rpcHelp, /members\(/)
  assert.equal((await adapter.rpcCall('status', [], context)).pendingMessages, 0)
  assert.equal((await adapter.rpcCall('chat', [], context)).key, 'qq:100|group:g1')
  assert.deepEqual((await adapter.rpcCall('members', [], context)).data, [
    { id: 'u1', name: '小明' },
    { id: 'bot-x', name: '陈晓雪', isBot: true },
  ])
  assert.deepEqual(await adapter.rpcCall('members_all', [50], context), {
    data: [{ id: 'u1', name: '小明' }, { id: 'bot-x', name: '陈晓雪', isBot: true }],
    complete: true,
  })
  assert.equal((await adapter.rpcCall('read_message', ['m1'], context)).text, 'native')
  assert.deepEqual(await adapter.rpcCall('history', [0, 1], context), [
    { key: 'm1', seq: 1, chat: { key: 'qq:100|group:g1' }, limit: 1 },
  ])
  assert.equal((await adapter.rpcCall('latest', [], context)).key, 'm2')
  await assert.rejects(() => adapter.rpcCall('members', [], {}), /当前不在 DSH IM 会话中/)
  const fragment = {
    type: 'message',
    attrs: {},
    children: [{
      type: 'button',
      attrs: { type: 'link', href: 'https://example.com' },
      children: [{ type: 'text', attrs: { content: '打开' }, children: [] }],
    }],
  }
  const result = await adapter.rpcCall('send', [fragment], context)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.messageId, 'sent:1')
  assert.equal(sent[0].chat, 'qq:100|group:g1')
  assert.equal(sent[0].content.children[0].type, 'button')
  assert.equal(adapter.rpcReadOnly.includes('members'), true)
  assert.equal(adapter.rpcReadOnly.includes('send'), false)
  const group = core.ensureGroup({ adapterId: 'dsh-im', chatId: 'qq:100|group:g1' })
  const member = group.members.find((item) => item.externalId === 'bot-x')
  assert.equal(member.isBot, true)
  assert.equal(core.person(member.personId).isBot, true)
  im.members = async () => { throw new Error('no permission to perform this request') }
  await assert.rejects(() => adapter.rpcCall('members', [], context), /11253/)
  await core.stop()
})

test('DSH IM recall and group admin tools are not owner-gated and accept member names', async () => {
  process.env.DSH_HOME = tempDir('ouk-dsh-im-tools-')
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('dsh-im', true)
  const groupChat = 'qq:100|group:g-tools'
  const group = core.ensureGroup({ adapterId: 'dsh-im', chatId: groupChat, name: '工具群' })
  const conversation = core.ensureConversation({ adapterId: 'dsh-im', chatId: groupChat, personId: group.id, name: '工具群' })
  core.syncGroupMembers(group, {
    adapterId: 'dsh-im',
    members: [
      { id: 'openid-XiaoHong', name: '小红', address: 'openid-xiaohong' },
      { id: 'openid-XiaoMing', name: '小明', address: 'openid-xiaoming' },
    ],
  })
  conversation.history.push({ role: 'me', text: '我说的', messageId: 'm-1', seq: 1 })
  conversation.history.push({ role: 'friend', name: '小红', text: '她说的', messageId: 'f-1', seq: 2 })
  const calls = []
  const transport = {
    async recallMessages(chat, ids) {
      calls.push({ kind: 'recall', chat, ids })
      return { deleted: ids.length, errors: [] }
    },
    async groupAction(chat, action, args) {
      calls.push({ kind: 'admin', chat, action, args })
      return { ok: true }
    },
  }
  const tools = Object.fromEntries(createDshImTools({ adapter: transport, core }).map((tool) => [tool.name, tool]))
  const recall = await tools.ouk_message_recall.execute({ chatId: groupChat, from: 'others' }, {})
  assert.equal(recall.ok, true)
  assert.deepEqual(calls[0], { kind: 'recall', chat: { chatId: groupChat }, ids: ['f-1'] })
  assert.equal(conversation.history.some((entry) => entry.messageId === 'f-1'), false)
  const kick = await tools.ouk_group_admin.execute({ chatId: groupChat, action: 'kick', member: '小红' }, {})
  assert.equal(kick.ok, true)
  assert.equal(calls[1].kind, 'admin')
  assert.deepEqual(calls[1].args.memberOpenIds, ['openid-XiaoHong'])
  await core.stop()
})
