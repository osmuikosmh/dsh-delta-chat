import assert from 'node:assert/strict'
import test from 'node:test'

const {
  applyKnowledgeOps,
  ensureKnowledge,
  knowledgeItems,
  knowledgePerson,
  saveKnowledgePerson,
} = await import('../lib/knowledge.js')
const { buildGlobalKnowledge, buildPromptMemory } = await import('../lib/memory-ops.js')

test('global knowledge is editable independently of person memories', () => {
  const state = {}
  ensureKnowledge(state)
  const added = applyKnowledgeOps(state, {
    action: 'add', track: 'memory', kind: 'fact', text: 'B 站空间链接可以查 UP 主信息', triggers: ['B站', 'UP主'],
  })
  assert.equal(added.ok, true)
  assert.equal(added.applied, 1)
  assert.equal(knowledgeItems(state).length, 1)
  assert.equal(state.knowledge.items[0].text, 'B 站空间链接可以查 UP 主信息')
  assert.deepEqual(state.knowledge.items[0].triggers, ['B站', 'UP主'])

  const duplicate = applyKnowledgeOps(state, {
    action: 'add', track: 'memory', kind: 'fact', text: 'B 站空间链接可以查 UP 主信息',
  })
  assert.equal(duplicate.ok, true)
  assert.equal(duplicate.skipped, 1)
  assert.equal(knowledgeItems(state).length, 1)

  const replaced = applyKnowledgeOps(state, {
    action: 'replace', match: 'UP 主信息', text: 'B 站空间链接可以查 UP 主和作品信息',
  })
  assert.equal(replaced.ok, true)
  assert.match(knowledgeItems(state)[0].text, /作品信息/)

  const person = knowledgePerson(state)
  assert.equal(person.kind, 'global')
  assert.equal(person.memories, state.knowledge)
  person.memories.memoryVersion = 7
  person.memoryVersion = 7
  saveKnowledgePerson(state, person)
  assert.equal(state.knowledge.memoryVersion, 7)

  const removed = applyKnowledgeOps(state, { action: 'remove', match: '空间链接' })
  assert.equal(removed.ok, true)
  assert.equal(knowledgeItems(state).length, 0)
})

test('global knowledge only enters prompts when relevant', () => {
  const state = {}
  applyKnowledgeOps(state, [
    { action: 'add', kind: 'fact', text: '杭州公共自行车需要扫码', triggers: ['杭州', '自行车'] },
    { action: 'add', kind: 'fact', text: '火星没有氧气', triggers: ['火星'] },
  ])
  const items = knowledgeItems(state)
  const built = buildGlobalKnowledge({ items, query: '周末去杭州骑自行车', limit: 4, maxChars: 500 })
  assert.match(built, /杭州公共自行车/)
  assert.doesNotMatch(built, /火星/)

  const prompt = buildPromptMemory({
    person: { id: 'p1', memories: {} },
    query: '杭州公共自行车怎么用',
    globalKnowledge: items,
    knowledgeLimit: 2,
    knowledgeLimitChars: 200,
  })
  assert.match(prompt.knowledge, /杭州公共自行车/)
  assert.match(prompt.text, /\[Global knowledge\]/)
  const unrelated = buildPromptMemory({
    person: { id: 'p1', memories: {} },
    query: '今天吃什么',
    globalKnowledge: items,
  })
  assert.equal(unrelated.knowledge, '')
  assert.doesNotMatch(unrelated.text, /Global knowledge/)
})
