import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { describeGroupImage, ensureGroupImageNotes, imageNoteSuffix } = await import('../lib/group-image-notes.js')
const { buildGroupScreenPrompt, GROUP_SCREEN_SYSTEM } = await import('../lib/group-screen.js')
const { buildGroupJudgePrompt, GROUP_JUDGE_SYSTEM } = await import('../lib/group-judge.js')
const { SYSTEM_RULES } = await import('../lib/persona.js')

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

test('group image notes describe a thumbnail once and cache the note', async () => {
  const dir = tempDir('ouk-group-image-')
  const file = path.join(dir, 'timetable.png')
  fs.writeFileSync(file, PNG_1X1)
  const calls = []
  const batch = [{
    name: 'Feng',
    text: '[image: timetable.png]',
    attachments: [{ path: file, name: 'timetable.png', mime: 'image/png' }],
  }]
  const core = { audit() {} }
  const first = await ensureGroupImageNotes({
    ctx: {},
    core,
    entries: batch,
    describe: async ({ attachment }) => {
      calls.push(attachment.path)
      return '图片速览：一张课表截图'
    },
  })
  assert.equal(first, 1)
  assert.equal(batch[0].attachments[0].imageNote, '一张课表截图')
  assert.match(imageNoteSuffix(batch[0]), /图片速览：一张课表截图/)

  const second = await ensureGroupImageNotes({
    ctx: {},
    core,
    entries: batch,
    describe: async () => {
      calls.push('again')
      return '不应再次调用'
    },
  })
  assert.equal(second, 0)
  assert.equal(calls.length, 1)
  assert.equal(batch[0].attachments[0].imageNote, '一张课表截图')
})

test('describeGroupImage resizes the picture and sends one image block to the utility model', async () => {
  const dir = tempDir('ouk-group-image-model-')
  const file = path.join(dir, 'photo.png')
  fs.writeFileSync(file, PNG_1X1)
  let seen = null
  const saved = []
  const llm = {
    stream(options) {
      seen = options
      return (async function* () {
        yield { type: 'text-delta', text: '课程表截图，周五第五大节写着围棋' }
      })()
    },
  }
  const attachments = {
    async saveImage(input) {
      saved.push(input)
      return { attachmentId: 'image-1', mediaType: input.mediaType, bytes: input.data.byteLength, width: 1, height: 1 }
    },
  }
  const ctx = {
    llm,
    attachments,
    get(name) {
      if (name === 'llm') return llm
      if (name === 'attachments') return attachments
      return undefined
    },
  }
  const core = {
    root: dir,
    setting: (key) => key === 'utilityPreset' ? 'minimal' : '',
    resolvePrefilterSelection: async () => ({ provider: 'p', model: 'm' }),
    audit() {},
  }
  const note = await describeGroupImage({
    ctx,
    core,
    entry: { name: 'Feng', text: '[image: photo.png]' },
    attachment: { path: file, name: 'photo.png' },
  })
  assert.equal(note, '课程表截图，周五第五大节写着围棋')
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mediaType, 'image/jpeg')
  assert.deepEqual(seen.messages[0].content[0], { type: 'text', text: '发送者：Feng\n伴随文字：[image: photo.png]\n请写这张图的速览。' })
  assert.deepEqual(seen.messages[0].content[1], {
    type: 'image',
    attachment: { attachmentId: 'image-1', mediaType: 'image/jpeg', bytes: saved[0].data.byteLength, width: 1, height: 1 },
  })
  assert.equal(seen.purpose, 'ouk-group-image')
})

test('group filter prompts include image notes and tell both stages to consider follow-up pictures', () => {
  assert.match(GROUP_SCREEN_SYSTEM, /图片速览/)
  assert.match(GROUP_JUDGE_SYSTEM, /图片速览/)
  assert.match(SYSTEM_RULES, /Read before you guess/)
  assert.match(SYSTEM_RULES, /do not fire a reply or a question at every line/i)
  const group = { id: 'g1', kind: 'group', name: '周末群', members: [{ name: 'Feng' }] }
  const core = { displayName: () => '深酱', state: { conversations: {} }, audit() {} }
  const pending = [{
    seq: 2,
    name: 'Feng',
    text: '[image: timetable.png]',
    attachments: [{ path: '/tmp/timetable.png', name: 'timetable.png', imageNote: '一张课表截图，周五第五节课是围棋' }],
  }]
  const screen = buildGroupScreenPrompt({ core, group, pending, trigger: 'message' })
  assert.match(screen, /图片速览：一张课表截图，周五第五节课是围棋/)
  assert.match(screen, /\[图片提示\]/)
  const judge = buildGroupJudgePrompt({ core, group, pending, trigger: 'message' })
  assert.match(judge, /图片速览：一张课表截图，周五第五节课是围棋/)
  assert.match(judge, /\[图片提示\]/)
  assert.match(judge, /用户可能先发文字、随后补图/)
})
