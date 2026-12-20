import { applyMemoryOps } from './memory-ops.js'

export const GLOBAL_KNOWLEDGE_ID = 'global'
export const GLOBAL_KNOWLEDGE_CHAR_LIMIT = 2400

/** The global notebook: plain knowledge that is not about one person or group. */
export function ensureKnowledge(state) {
  if (!state.knowledge || typeof state.knowledge !== 'object' || Array.isArray(state.knowledge)) {
    state.knowledge = { version: 2, items: Array.isArray(state.knowledge) ? state.knowledge : [] }
  }
  if (!Array.isArray(state.knowledge.items)) state.knowledge.items = []
  return state.knowledge
}

export function knowledgeItems(state) {
  const store = state?.knowledge
  if (Array.isArray(store)) return store
  return Array.isArray(store?.items) ? store.items : []
}

export function setKnowledgeItems(state, items) {
  ensureKnowledge(state).items = items
}

export function applyKnowledgeOps(state, rawOps, opts = {}) {
  const store = ensureKnowledge(state)
  const holder = { memories: store, memoryVersion: Number(store.memoryVersion) || 0 }
  const result = applyMemoryOps(holder, rawOps, {
    userCharLimit: 1,
    memoryCharLimit: GLOBAL_KNOWLEDGE_CHAR_LIMIT,
    ...opts,
  })
  if (result.ok) {
    state.knowledge = holder.memories
    ensureKnowledge(state).memoryVersion = Number(holder.memoryVersion) || 0
  }
  return result
}

/** A virtual person-shaped view so the memory API/editor can reuse its code. */
export function knowledgePerson(state) {
  const store = ensureKnowledge(state)
  return {
    id: GLOBAL_KNOWLEDGE_ID,
    kind: 'global',
    name: '全局知识',
    memories: store,
    memoryVersion: Number(store.memoryVersion) || 0,
    longMemory: '',
    mergedUsers: [],
  }
}

export function saveKnowledgePerson(state, person) {
  state.knowledge = person.memories
  ensureKnowledge(state).memoryVersion = Number(person.memoryVersion) || 0
}
