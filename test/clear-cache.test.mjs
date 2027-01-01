import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { tempDir } from './tmp.mjs'

const { runClearCache, createClearCache, listWorkspaceFiles } = await import('../lib/clear-cache.js')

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
  const core = {
    personDir: () => personDir,
    audit: (event, data) => events.push([event, data]),
  }
  const person = { id: 'p-test', name: '测试' }
  const conversation = {
    personId: person.id,
    history: [
      { role: 'friend', name: '测试', text: '把旧临时文件清掉' },
      { role: 'me', text: '好的' },
    ],
  }
  return { root, core, person, conversation, events }
}

test('clear cache deletes only approved regular workspace files and ignores unsafe paths', async () => {
  const { root, core, person, conversation, events } = setup({
    'old.txt': 'old',
    'inbox/keep.txt': 'keep',
    '.git/config': 'git',
  })
  const outside = tempDir('ouk-clearcache-outside-')
  const outsideFile = path.join(outside, 'secret.txt')
  fs.writeFileSync(outsideFile, 'secret')
  fs.symlinkSync(outsideFile, path.join(root, 'link.txt'))

  const chatPrompts = []
  const judgePrompts = []
  const result = await runClearCache({
    core,
    person,
    conversation,
    workspace: root,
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

  assert.equal(result.ok, true)
  assert.deepEqual(result.deleted.map((item) => item.path), ['old.txt'])
  assert.equal(fs.existsSync(path.join(root, 'old.txt')), false)
  assert.equal(fs.existsSync(path.join(root, 'inbox/keep.txt')), true)
  assert.equal(fs.existsSync(path.join(outside, 'secret.txt')), true)
  assert.equal(fs.existsSync(path.join(root, '.git/config')), true)
  assert.deepEqual(result.ignored.sort(), ['../secret.txt', 'link.txt', 'missing.txt', outsideFile].sort())
  assert.equal(chatPrompts.length, 1)
  assert.match(chatPrompts[0], /old\.txt/)
  assert.match(chatPrompts[0], /inbox\/keep\.txt/)
  assert.match(chatPrompts[0], /最近对话/)
  assert.equal(judgePrompts.length, 1)
  assert.match(judgePrompts[0], /old\.txt/)
  assert.match(judgePrompts[0], /已经不再需要的临时文件/)
  assert.match(judgePrompts[0], /inbox\/keep\.txt/, 'every in-workspace candidate reaches the judge')
  assert.equal(judgePrompts[0].includes('../secret.txt'), false, 'paths outside the workspace never reach the judge')
  assert.deepEqual(events.map(([name]) => name), ['clear_cache.start', 'clear_cache.proposed', 'clear_cache.done'])
  assert.deepEqual(listWorkspaceFiles(root).files.map((file) => file.path), ['inbox/keep.txt'])
})

test('clear cache rejects candidates the judge omits or rejects', async () => {
  const { root, core, person, conversation } = setup({ 'a.txt': 'a', 'b.txt': 'b' })
  const result = await runClearCache({
    core,
    person,
    conversation,
    workspace: root,
    askChat: async () => JSON.stringify({ delete: [{ path: 'a.txt' }, { path: 'b.txt' }] }),
    askJudge: async () => JSON.stringify({ approved: ['a.txt'], rejected: [{ path: 'b.txt', reason: '仍在使用' }] }),
  })
  assert.equal(result.ok, true)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), false)
  assert.equal(fs.existsSync(path.join(root, 'b.txt')), true)
  assert.equal(result.rejected.some((item) => item.path === 'b.txt'), true)
  assert.match(result.summary, /未删除 1 个/)
})

test('clear cache fails closed when the chat model never returns a usable list', async () => {
  const { root, core, person, conversation, events } = setup({ 'a.txt': 'a' })
  let chatCalls = 0
  let judgeCalls = 0
  const result = await runClearCache({
    core,
    person,
    conversation,
    workspace: root,
    askChat: async () => { chatCalls += 1; return '这不是 JSON' },
    askJudge: async () => { judgeCalls += 1; return '{"approved":["a.txt"]}' },
  })
  assert.equal(result.ok, false)
  assert.equal(chatCalls, 2)
  assert.equal(judgeCalls, 0)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
  assert.match(result.summary, /没有给出可用的文件清单/)
  assert.equal(events.some(([name]) => name === 'clear_cache.chat_failed'), true)
})

test('clear cache deletes nothing when the judge model never returns a valid decision', async () => {
  const { root, core, person, conversation, events } = setup({ 'a.txt': 'a' })
  let judgeCalls = 0
  const result = await runClearCache({
    core,
    person,
    conversation,
    workspace: root,
    askChat: async () => JSON.stringify({ delete: [{ path: 'a.txt' }] }),
    askJudge: async () => { judgeCalls += 1; return 'not json' },
  })
  assert.equal(result.ok, true)
  assert.equal(judgeCalls, 2)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
  assert.equal(result.deleted.length, 0)
  assert.equal(result.rejected.length, 1)
  assert.match(result.summary, /判断模型没有给出有效的校验结果/)
  assert.equal(events.some(([name]) => name === 'clear_cache.judge_failed'), true)
})

test('clear cache stops before calling any model when the workspace has no files', async () => {
  const { root, core, person, conversation } = setup()
  let called = false
  const result = await runClearCache({
    core,
    person,
    conversation,
    workspace: root,
    askChat: async () => { called = true; return '{"delete":[]}' },
    askJudge: async () => { called = true; return '{}' },
  })
  assert.equal(result.ok, true)
  assert.equal(called, false)
  assert.match(result.summary, /没有可清理的普通文件/)
  assert.match(result.summary, /没有可清理的普通文件/)
})

test('clear cache treats a valid empty delete list as nothing to clean', async () => {
  const { root, core, person, conversation } = setup({ 'keep.txt': 'keep' })
  let judgeCalls = 0
  const result = await runClearCache({
    core,
    person,
    conversation,
    workspace: root,
    askChat: async () => '{"delete":[]}',
    askJudge: async () => { judgeCalls += 1; return '{}' },
  })
  assert.equal(result.ok, true)
  assert.equal(judgeCalls, 0)
  assert.equal(fs.existsSync(path.join(root, 'keep.txt')), true)
  assert.match(result.summary, /没有需要删除的文件/)
})

test('clear cache ignores rejection of paths that were never candidates', async () => {
  const { root, core, person, conversation } = setup({ 'a.txt': 'a', 'b.txt': 'b' })
  const result = await runClearCache({
    core,
    person,
    conversation,
    workspace: root,
    askChat: async () => JSON.stringify({ delete: [{ path: 'a.txt' }] }),
    askJudge: async () => JSON.stringify({ approved: [], rejected: [{ path: 'b.txt', reason: '不在候选里' }] }),
  })
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true)
  assert.equal(fs.existsSync(path.join(root, 'b.txt')), true)
  assert.equal(result.rejected.length, 1)
  assert.equal(result.rejected[0].path, 'a.txt')
  assert.match(result.rejected[0].reason, /未明确允许/)
})

test('the workspace lister skips symlinks and keeps deterministic order', () => {
  const root = tempDir('ouk-clearcache-list-')
  fs.mkdirSync(path.join(root, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(root, 'new.txt'), 'x')
  fs.writeFileSync(path.join(root, 'nested', 'old.txt'), 'x')
  fs.utimesSync(path.join(root, 'nested', 'old.txt'), new Date(1000), new Date(1000))
  fs.symlinkSync(path.join(root, 'new.txt'), path.join(root, 'link.txt'))
  const files = listWorkspaceFiles(root).files
  assert.deepEqual(files.map((file) => file.path), ['nested/old.txt', 'new.txt'])
})

test('createClearCache deduplicates concurrent calls per person', async () => {
  const { core, person, root, conversation } = setup({ 'skip.txt': 'x' })
  let entered
  const started = new Promise((resolve) => { entered = resolve })
  let release
  const hold = new Promise((resolve) => { release = resolve })
  const clear = createClearCache({
    core: { ...core, person: () => person },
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

test('clear cache wakes the default chat model for candidates and the utility model for judging', async () => {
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
    defaultSelection: () => ({ provider: 'chat-p', model: 'chat-m', reasoningEffort: 'high' }),
    resolveUtilitySelection: async () => ({ provider: 'judge-p', model: 'judge-m' }),
  }
  const result = await runClearCache({ ctx, core: modelCore, person, conversation, workspace: root })
  assert.equal(result.ok, true)
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), false)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].purpose, 'ouk-clear-cache-chat')
  assert.equal(calls[0].provider, 'chat-p')
  assert.equal(calls[0].model, 'chat-m')
  assert.equal(calls[0].reasoningEffort, 'high')
  assert.equal(calls[1].purpose, 'ouk-clear-cache-judge')
  assert.equal(calls[1].provider, 'judge-p')
  assert.equal(calls[1].model, 'judge-m')
})
