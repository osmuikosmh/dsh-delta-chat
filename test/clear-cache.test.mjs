import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { tempDir } from './tmp.mjs'

const { createClearCache, listWorkspaceFiles } = await import('../lib/clear-cache.js')

function setup(files = {}) {
  const personDir = tempDir('ouk-clearcache-')
  const root = path.join(personDir, 'workspace')
  fs.mkdirSync(root, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(root, name)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  const events = []
  const person = { id: 'p-test', name: '测试' }
  const core = {
    personDir: () => personDir,
    person: (id) => (id === person.id ? person : null),
    audit: (event, data) => events.push([event, data]),
  }
  const conversation = {
    personId: person.id,
    history: [
      { role: 'friend', name: '测试', text: '把旧临时文件清掉' },
      { role: 'me', text: '好的' },
    ],
  }
  return { root, core, person, conversation, events }
}

function clearer(core, models = {}) {
  return createClearCache({ core, askChat: models.askChat, askJudge: models.askJudge })
}

test('clearcache preview reports totals, deletes nothing, and confirm performs the approved deletion', async () => {
  const { root, core, person, conversation, events } = setup({
    'old.txt': 'old!!',
    'inbox/keep.txt': 'keep',
    '.git/config': 'git',
  })
  const outside = tempDir('ouk-clearcache-outside-')
  const outsideFile = path.join(outside, 'secret.txt')
  fs.writeFileSync(outsideFile, 'secret')
  fs.symlinkSync(outsideFile, path.join(root, 'link.txt'))

  const chatPrompts = []
  const judgePrompts = []
  const clear = clearer(core, {
    askChat: async ({ prompt }) => {
      chatPrompts.push(prompt)
      return JSON.stringify({
        delete: [
          { path: 'old.txt', reason: '已经不再需要的临时文件' },
          { path: 'inbox/keep.txt', reason: '仍在使用' },
          { path: '../secret.txt', reason: '路径穿越' },
          { path: outsideFile, reason: '工作区外绝对路径' },
          { path: 'missing.txt', reason: '不存在' },
          { path: 'link.txt', reason: '符号链接' },
        ],
      })
    },
    askJudge: async ({ prompt }) => {
      judgePrompts.push(prompt)
      return JSON.stringify({
        approved: ['old.txt'],
        rejected: [{ path: 'inbox/keep.txt', reason: '仍在使用' }],
      })
    },
  })

  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.ok, true)
  assert.equal(preview.phase, 'preview')
  assert.equal(preview.needsConfirm, true)
  assert.equal(preview.totalBytes, 9, 'total counts old.txt (5) + inbox/keep.txt (4), excluding .git and the symlink')
  assert.equal(preview.totalCount, 2)
  assert.equal(preview.reclaimableBytes, 5)
  assert.equal(preview.reclaimableCount, 1)
  assert.deepEqual(preview.files.map((item) => item.path), ['old.txt'])
  assert.equal(preview.rejected.some((item) => item.path === 'inbox/keep.txt'), true)
  assert.match(preview.summary, /工作区当前占用 9 B（共 2 个文件）/)
  assert.match(preview.summary, /预计清理 1 个文件，可释放 5 B/)
  assert.match(preview.summary, /\/clearcache confirm/)
  assert.equal(fs.existsSync(path.join(root, 'old.txt')), true, 'preview never deletes')
  assert.deepEqual(preview.ignored.sort(), ['../secret.txt', 'link.txt', 'missing.txt', outsideFile].sort())
  assert.equal(chatPrompts.length, 1)
  assert.match(chatPrompts[0], /old\.txt/)
  assert.match(chatPrompts[0], /inbox\/keep\.txt/)
  assert.match(chatPrompts[0], /最近对话/)
  assert.equal(judgePrompts.length, 1)
  assert.match(judgePrompts[0], /old\.txt/)
  assert.match(judgePrompts[0], /已经不再需要的临时文件/)
  assert.match(judgePrompts[0], /inbox\/keep\.txt/, 'every in-workspace candidate reaches the judge')
  assert.match(judgePrompts[0], /最近对话/, 'the judge sees the recent conversation too')
  assert.equal(judgePrompts[0].includes('../secret.txt'), false, 'paths outside the workspace never reach the judge')
  assert.deepEqual(events.map(([name]) => name), ['clear_cache.start', 'clear_cache.proposed', 'clear_cache.preview'])

  const confirmed = await clear({ personId: person.id, confirm: true })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.phase, 'deleted')
  assert.equal(confirmed.needsConfirm, false)
  assert.deepEqual(confirmed.deleted.map((item) => item.path), ['old.txt'])
  assert.equal(confirmed.freedBytes, 5)
  assert.equal(confirmed.totalBytesBefore, 9)
  assert.equal(confirmed.totalBytesAfter, 4)
  assert.equal(confirmed.totalCountAfter, 1)
  assert.match(confirmed.summary, /删除 1 个文件，释放 5 B/)
  assert.match(confirmed.summary, /工作区当前占用 4 B（共 1 个文件）/)
  assert.equal(fs.existsSync(path.join(root, 'old.txt')), false)
  assert.equal(fs.existsSync(path.join(root, 'inbox/keep.txt')), true)
  assert.equal(fs.existsSync(path.join(outside, 'secret.txt')), true)
  assert.equal(fs.existsSync(path.join(root, '.git/config')), true)
  assert.deepEqual(events.map(([name]) => name), ['clear_cache.start', 'clear_cache.proposed', 'clear_cache.preview', 'clear_cache.done'])
  assert.deepEqual(listWorkspaceFiles(root).files.map((file) => file.path), ['inbox/keep.txt'])
})

test('confirmed deletion rejects candidates the judge omitted or rejected', async () => {
  const { root, core, person, conversation } = setup({ 'a.txt': 'a', 'b.txt': 'b' })
  const clear = clearer(core, {
    askChat: async () => JSON.stringify({ delete: [{ path: 'a.txt' }, { path: 'b.txt' }] }),
    askJudge: async () => JSON.stringify({ approved: ['a.txt'], rejected: [{ path: 'b.txt', reason: '仍在使用' }] }),
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.needsConfirm, true)
  assert.deepEqual(preview.files.map((item) => item.path), ['a.txt'])
  assert.equal(preview.rejected.some((item) => item.path === 'b.txt'), true)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
  assert.equal(fs.existsSync(path.join(root, 'b.txt')), true)

  const confirmed = await clear({ personId: person.id, confirm: true })
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), false)
  assert.equal(fs.existsSync(path.join(root, 'b.txt')), true)
  assert.equal(confirmed.rejected.length, 0, 'b.txt was already rejected in the preview and was never scheduled for deletion')
  assert.match(confirmed.summary, /删除 1 个文件/)
})

test('clearcache fails closed when the chat model never returns a usable list', async () => {
  const { root, core, person, conversation, events } = setup({ 'a.txt': 'a' })
  let chatCalls = 0
  let judgeCalls = 0
  const clear = clearer(core, {
    askChat: async () => { chatCalls += 1; return '这不是 JSON' },
    askJudge: async () => { judgeCalls += 1; return '{"approved":["a.txt"]}' },
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.ok, false)
  assert.equal(preview.needsConfirm, false)
  assert.equal(chatCalls, 2)
  assert.equal(judgeCalls, 0)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
  assert.match(preview.summary, /没有给出可用的文件清单/)
  assert.match(preview.summary, /工作区当前占用 1 B（共 1 个文件）/)
  assert.equal(events.some(([name]) => name === 'clear_cache.chat_failed'), true)

  const confirmed = await clear({ personId: person.id, confirm: true })
  assert.equal(confirmed.ok, false)
  assert.match(confirmed.summary, /没有待确认的清理/)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
})

test('clearcache deletes nothing and stores no confirmation when the judge model fails', async () => {
  const { root, core, person, conversation, events } = setup({ 'a.txt': 'a' })
  let judgeCalls = 0
  const clear = clearer(core, {
    askChat: async () => JSON.stringify({ delete: [{ path: 'a.txt' }] }),
    askJudge: async () => { judgeCalls += 1; return 'not json' },
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.ok, false)
  assert.equal(preview.needsConfirm, false)
  assert.equal(judgeCalls, 2)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
  assert.match(preview.summary, /判断模型没有给出有效的校验结果/)
  assert.match(preview.summary, /工作区当前占用 1 B（共 1 个文件）/)
  assert.equal(events.some(([name]) => name === 'clear_cache.judge_failed'), true)

  const confirmed = await clear({ personId: person.id, confirm: true })
  assert.equal(confirmed.ok, false)
  assert.match(confirmed.summary, /没有待确认的清理/)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
})

test('clearcache stops before calling any model when the workspace has no files', async () => {
  const { root, core, person, conversation } = setup()
  let called = false
  const clear = clearer(core, {
    askChat: async () => { called = true; return '{"delete":[]}' },
    askJudge: async () => { called = true; return '{}' },
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.ok, true)
  assert.equal(preview.needsConfirm, false)
  assert.equal(called, false)
  assert.match(preview.summary, /工作区当前占用 0 B（共 0 个文件）/)
  assert.match(preview.summary, /没有可清理的普通文件/)
  assert.equal(preview.totalBytes, 0)
  assert.equal(preview.totalCount, 0)
})

test('clearcache treats a valid empty delete list as nothing to clean', async () => {
  const { root, core, person, conversation } = setup({ 'keep.txt': 'keep' })
  let judgeCalls = 0
  const clear = clearer(core, {
    askChat: async () => '{"delete":[]}',
    askJudge: async () => { judgeCalls += 1; return '{}' },
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.ok, true)
  assert.equal(preview.needsConfirm, false)
  assert.equal(judgeCalls, 0)
  assert.equal(fs.existsSync(path.join(root, 'keep.txt')), true)
  assert.match(preview.summary, /工作区当前占用 4 B（共 1 个文件）/)
  assert.match(preview.summary, /本次没有审核通过、可清理的文件/)
  assert.equal(preview.totalBytes, 4)
})

test('clearcache ignores rejection of paths that were never candidates', async () => {
  const { root, core, person, conversation } = setup({ 'a.txt': 'a', 'b.txt': 'b' })
  const clear = clearer(core, {
    askChat: async () => JSON.stringify({ delete: [{ path: 'a.txt' }] }),
    askJudge: async () => JSON.stringify({ approved: [], rejected: [{ path: 'b.txt', reason: '不在候选里' }] }),
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.needsConfirm, false)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
  assert.equal(fs.existsSync(path.join(root, 'b.txt')), true)
  assert.equal(preview.files.length, 0)
  assert.equal(preview.rejected.length, 1)
  assert.equal(preview.rejected[0].path, 'a.txt')
  assert.match(preview.rejected[0].reason, /未明确允许/)
})

test('cancel discards the pending plan and confirm then has nothing to delete', async () => {
  const { root, core, person, conversation, events } = setup({ 'a.txt': 'a' })
  const clear = clearer(core, {
    askChat: async () => JSON.stringify({ delete: [{ path: 'a.txt' }] }),
    askJudge: async () => JSON.stringify({ approved: ['a.txt'], rejected: [] }),
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.needsConfirm, true)
  const cancelled = await clear({ personId: person.id, cancel: true })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.phase, 'cancelled')
  assert.match(cancelled.summary, /已取消清理/)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
  const confirmed = await clear({ personId: person.id, confirm: true })
  assert.equal(confirmed.ok, false)
  assert.match(confirmed.summary, /没有待确认的清理/)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
  assert.equal(events.some(([name]) => name === 'clear_cache.cancelled'), true)
})

test('confirm rejects a file that changed after the preview', async () => {
  const { root, core, person, conversation } = setup({ 'a.txt': 'a' })
  const clear = clearer(core, {
    askChat: async () => JSON.stringify({ delete: [{ path: 'a.txt' }] }),
    askJudge: async () => JSON.stringify({ approved: ['a.txt'], rejected: [] }),
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.needsConfirm, true)
  const file = path.join(root, 'a.txt')
  fs.utimesSync(file, new Date(2000), new Date(2000))
  const confirmed = await clear({ personId: person.id, confirm: true })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.deleted.length, 0)
  assert.equal(confirmed.rejected.length, 1)
  assert.match(confirmed.rejected[0].reason, /发生了变化/)
  assert.equal(fs.existsSync(file), true)
  assert.match(confirmed.summary, /没有删除文件/)
})

test('the workspace lister skips symlinks, keeps deterministic order, and totals every regular file', () => {
  const root = tempDir('ouk-clearcache-list-')
  fs.mkdirSync(path.join(root, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(root, 'new.txt'), 'x')
  fs.writeFileSync(path.join(root, 'nested', 'old.txt'), 'yy')
  fs.utimesSync(path.join(root, 'nested', 'old.txt'), new Date(1000), new Date(1000))
  fs.symlinkSync(path.join(root, 'new.txt'), path.join(root, 'link.txt'))
  const listed = listWorkspaceFiles(root)
  assert.deepEqual(listed.files.map((file) => file.path), ['nested/old.txt', 'new.txt'])
  assert.equal(listed.totalCount, 2)
  assert.equal(listed.totalBytes, 3)
})

test('createClearCache deduplicates concurrent calls per person', async () => {
  const { core, person, root, conversation } = setup({ 'skip.txt': 'x' })
  let entered
  const started = new Promise((resolve) => { entered = resolve })
  let release
  const hold = new Promise((resolve) => { release = resolve })
  const clear = createClearCache({
    core,
    askChat: async () => {
      entered()
      await hold
      return '{"delete":[]}'
    },
  })
  const first = clear({ personId: person.id, conversation })
  await started
  const second = await clear({ personId: person.id, conversation })
  assert.equal(second.ok, false)
  assert.match(second.summary, /正在清理/)
  release()
  const result = await first
  assert.equal(result.ok, true)
  assert.equal(fs.existsSync(path.join(root, 'skip.txt')), true)
})

test('clearcache preview wakes the default chat model and the utility judge, then confirm deletes', async () => {
  const { root, core, person, conversation } = setup({ 'a.txt': 'a' })
  const calls = []
  const ctx = {
    get: (name) => (name === 'llm'
      ? {
        stream(options) {
          calls.push(options)
          const text = options.purpose === 'ouk-clear-cache-chat'
            ? JSON.stringify({ delete: [{ path: 'a.txt', reason: '旧缓存' }] })
            : JSON.stringify({ approved: ['a.txt'], rejected: [] })
          return (async function* gen() {
            yield { type: 'text-delta', text }
          })()
        },
      }
      : null),
  }
  const modelCore = {
    ...core,
    person: () => person,
    defaultSelection: () => ({ provider: 'chat-p', model: 'chat-m', reasoningEffort: 'high' }),
    resolveUtilitySelection: async () => ({ provider: 'judge-p', model: 'judge-m' }),
  }
  const clear = createClearCache({ ctx, core: modelCore })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.ok, true)
  assert.equal(preview.needsConfirm, true)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].purpose, 'ouk-clear-cache-chat')
  assert.equal(calls[0].provider, 'chat-p')
  assert.equal(calls[0].model, 'chat-m')
  assert.equal(calls[0].reasoningEffort, 'high')
  assert.equal(calls[1].purpose, 'ouk-clear-cache-judge')
  assert.equal(calls[1].provider, 'judge-p')
  assert.equal(calls[1].model, 'judge-m')
  const confirmed = await clear({ personId: person.id, confirm: true })
  assert.equal(confirmed.ok, true)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), false)
  assert.equal(calls.length, 2, 'confirm uses the stored plan without another model call')
})

test('clearcache manifest includes directory totals and newer large files, not just the oldest files', async () => {
  const { root, core, person, conversation } = setup()
  for (let index = 0; index < 320; index += 1) {
    const file = path.join(root, `old-${String(index).padStart(3, '0')}.txt`)
    fs.writeFileSync(file, 'x')
    fs.utimesSync(file, new Date(1000), new Date(1000))
  }
  fs.mkdirSync(path.join(root, 'project'), { recursive: true })
  fs.writeFileSync(path.join(root, 'project', 'big-new.bin'), 'x'.repeat(5000))
  let chatPrompt = ''
  const clear = clearer(core, {
    askChat: async ({ prompt }) => { chatPrompt = prompt; return '{"delete":[]}' },
    askJudge: async () => { throw new Error('judge must not be called for an empty proposal') },
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.ok, true)
  assert.equal(preview.totalCount, 321)
  assert.match(chatPrompt, /\[目录概览\]/)
  assert.match(chatPrompt, /\[最大的文件\]/)
  assert.match(chatPrompt, /project\/big-new\.bin/)
  assert.match(chatPrompt, /未全部列出/)
  assert.match(chatPrompt, /old-000\.txt/)
})

test('clearcache retry keeps the full file manifest so the chat model can pick paths', async () => {
  const { root, core, person, conversation } = setup({
    'inbox/old-photo.jpg': 'jpeg',
    'notes/keep.md': 'keep',
  })
  const prompts = []
  const clear = clearer(core, {
    askChat: async ({ prompt, maxTokens }) => {
      prompts.push({ prompt, maxTokens })
      if (prompts.length === 1) return '{"delete":[{"path":"inbox/old-photo.jpg","reason":"旧的聊天附件'
      return JSON.stringify({ delete: [{ path: 'inbox/old-photo.jpg', reason: '旧的聊天附件副本' }] })
    },
    askJudge: async () => JSON.stringify({ approved: ['inbox/old-photo.jpg'], rejected: [] }),
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.ok, true)
  assert.equal(preview.needsConfirm, true)
  assert.deepEqual(preview.files.map((item) => item.path), ['inbox/old-photo.jpg'])
  assert.equal(prompts.length, 2)
  assert.match(prompts[0].prompt, /inbox\/old-photo\.jpg/)
  assert.match(prompts[1].prompt, /inbox\/old-photo\.jpg/, 'the retry prompt still carries the file manifest')
  assert.match(prompts[1].prompt, /\[inbox 聊天附件缓存\]/)
  assert.ok(prompts[0].maxTokens >= 2000, 'enough output budget to list many candidates')
  assert.equal(fs.existsSync(path.join(root, 'inbox/old-photo.jpg')), true)
})

test('clearcache manifest lists old inbox attachments even when they are not among the largest files', async () => {
  const { root, core, person, conversation } = setup()
  fs.mkdirSync(path.join(root, 'inbox'), { recursive: true })
  fs.mkdirSync(path.join(root, 'project'), { recursive: true })
  for (let index = 0; index < 30; index += 1) {
    const big = path.join(root, 'project', `big-${String(index).padStart(3, '0')}.bin`)
    fs.writeFileSync(big, 'x'.repeat(2000))
  }
  const inboxFile = path.join(root, 'inbox', 'old-photo.jpg')
  fs.writeFileSync(inboxFile, 'x')
  fs.utimesSync(inboxFile, new Date(1000), new Date(1000))
  let chatPrompt = ''
  let system = ''
  const clear = clearer(core, {
    askChat: async (input) => {
      chatPrompt = input.prompt
      system = input.system
      return '{"delete":[]}'
    },
    askJudge: async () => { throw new Error('judge must not be called for an empty proposal') },
  })
  const preview = await clear({ personId: person.id, conversation })
  assert.equal(preview.ok, true)
  assert.match(chatPrompt, /\[inbox 聊天附件缓存\]/)
  assert.match(chatPrompt, /inbox\/old-photo\.jpg/)
  assert.match(system, /inbox\/ 是平台自动下载的聊天附件副本/)
})
