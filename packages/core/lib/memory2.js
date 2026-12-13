/**
 * Layered memory with weights, like a person's memory.
 *
 * Three stores, roughly the shape biology uses:
 *   - short (working memory): tiny, minutes to hours, volatile
 *   - mid   (episodic): days to weeks, consolidated by use
 *   - long  (semantic): months+, only the things that keep coming back
 *
 * Every item carries a weight 0..100. Being called (used) raises it, idleness
 * lowers it. Crossing a threshold promotes an item a level; falling under the
 * floor demotes it, and at the bottom it is forgotten. Capacity is capped per
 * level, so the weakest item is evicted when a store overflows - forgetting is
 * a feature, not a bug.
 *
 * Relations are keyword based: items sharing meaningful words link to each
 * other, and recalling one pulls its neighbours in (spreading activation).
 */

const LEVELS = [
  { name: 'short', size: 24, capChars: 900, promote: 55, demote: 12, decay: 9, use: 14 },
  { name: 'mid', size: 16, capChars: 1400, promote: 80, demote: 32, decay: 4, use: 9 },
  { name: 'long', size: 12, capChars: 1800, promote: 100, demote: 45, decay: 1.2, use: 6 },
]

const STOP = new Set([
  'the', 'and', 'for', 'you', 'your', 'with', 'that', 'this', 'was', 'are', 'have', 'has',
  'but', 'not', 'then', 'just', 'like', 'very', 'really', 'today', 'now', 'there',
])

const DAY = 86_400_000

/** Merge per-deployment knobs (sizes / thresholds) into the defaults above. */
function normalizeOptions(options = {}) {
  const num = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback)
  return {
    sizes: [
      num(options.memShortSize, LEVELS[0].size),
      num(options.memMidSize, LEVELS[1].size),
      num(options.memLongSize, LEVELS[2].size),
    ],
    promote: [num(options.memPromoteShort, LEVELS[0].promote), num(options.memPromoteMid, LEVELS[1].promote), Infinity],
    demote: [
      num(options.memDemoteShort, LEVELS[0].demote),
      num(options.memDemoteMid, LEVELS[1].demote),
      num(options.memDemoteLong, LEVELS[2].demote),
    ],
    budget: num(options.memBudget, 2200),
  }
}

function norm(text = '') {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function words(text) {
  return norm(text).split(' ').filter((w) => w.length > 2 && !STOP.has(w))
}

function overlap(a, b) {
  const A = new Set(words(a))
  const B = new Set(words(b))
  if (!A.size || !B.size) return 0
  let hit = 0
  for (const w of A) if (B.has(w)) hit += 1
  return hit / Math.min(A.size, B.size)
}

function clip(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

export class LayeredMemory {
  constructor(state = null, options = {}) {
    this.items = []
    this.seq = 0
    this.options = normalizeOptions(options)
    this.load(state)
  }

  static fromString(text = '', options = {}) {
    const mem = new LayeredMemory(null, options)
    for (const line of String(text || '').split(/\n+/)) {
      const body = line.replace(/^[-•*\s]+/, '').trim()
      if (body.length < 4) continue
      mem.add(body, { level: 2, weight: 62 })
    }
    return mem
  }

  load(state) {
    if (!state || typeof state !== 'object') return this
    if (Array.isArray(state.items)) {
      for (const raw of state.items) {
        const text = clip(raw?.text, 240)
        if (!text) continue
        this.items.push({
          id: String(raw.id || `m${++this.seq}`),
          text,
          level: Math.max(0, Math.min(2, Number(raw.level) || 0)),
          weight: Math.max(0, Math.min(100, Number(raw.weight) || 20)),
          uses: Math.max(0, Number(raw.uses) || 0),
          created: Number(raw.created) || Date.now(),
          usedAt: Number(raw.usedAt) || Number(raw.created) || Date.now(),
          tags: Array.isArray(raw.tags) ? raw.tags.slice(0, 6).map((t) => clip(t, 24)) : [],
          triggers: Array.isArray(raw.triggers) ? raw.triggers.slice(0, 8).map((t) => clip(t, 24)).filter(Boolean) : [],
          links: [],
        })
      }
    }
    this.#relink()
    return this
  }

  toJSON() {
    return {
      version: 2,
      items: this.items.map(({ links, ...rest }) => ({ ...rest, links })),
    }
  }

  /** Add a new memory or reinforce an existing one. Returns the item. */
  add(text, { level = 0, weight = null, tags = [], triggers = [] } = {}) {
    const body = clip(text, 240)
    if (!body) return null
    const existing = this.items.find((item) => overlap(item.text, body) >= 0.72)
    if (existing) {
      existing.text = body
      existing.weight = Math.min(100, existing.weight + 10)
      existing.usedAt = Date.now()
      if (level > existing.level && existing.weight >= this.options.promote[existing.level]) existing.level = level
      if (triggers.length) {
        existing.triggers = Array.from(new Set([...(existing.triggers || []), ...triggers.map((t) => clip(t, 24)).filter(Boolean)])).slice(0, 8)
      }
      this.#relink()
      return existing
    }
    const item = {
      id: `m${++this.seq}`,
      text: body,
      level: Math.max(0, Math.min(2, Number(level) || 0)),
      weight: weight == null ? 24 : Math.max(0, Math.min(100, Number(weight) || 0)),
      uses: 0,
      created: Date.now(),
      usedAt: Date.now(),
      tags: Array.from(new Set(tags.map((t) => clip(t, 24)).filter(Boolean))).slice(0, 6),
      triggers: Array.from(new Set(triggers.map((t) => clip(t, 24)).filter(Boolean))).slice(0, 8),
      links: [],
    }
    this.items.push(item)
    this.#relink()
    return item
  }

  /**
   * Memories this message just walked into: a trigger word appears in the
   * text. Returns the matching items so the reply can be told "look here first".
   */
  hits(text) {
    const body = String(text || '').toLowerCase()
    if (!body) return []
    const out = []
    for (const item of this.items) {
      for (const trigger of item.triggers || []) {
        const needle = String(trigger || '').toLowerCase().trim()
        if (needle && body.includes(needle)) {
          out.push(item)
          break
        }
      }
    }
    return out
  }

  /** A memory was called: raise its weight and note when. */
  use(ids = []) {
    const set = new Set(ids.map(String))
    let touched = 0
    for (const item of this.items) {
      if (!set.has(item.id)) continue
      item.uses += 1
      item.usedAt = Date.now()
      item.weight = Math.min(100, item.weight + LEVELS[item.level].use)
      touched += 1
    }
    if (touched) this.#relink()
    return touched
  }

  /**
   * Time passes: idle items fade. `days` may be fractional; call it once per
   * turn with the elapsed time since the previous tick.
   */
  tick(days = 0) {
    const d = Number(days) || 0
    if (d <= 0) return []
    const gone = []
    for (const item of this.items) {
      item.weight = Math.max(0, item.weight - LEVELS[item.level].decay * d)
    }
    for (const item of this.items) {
      if (item.weight <= 0) gone.push(item.text)
    }
    return gone
  }

  /** Promote/demote/forget until the stores fit their capacities. */
  settle() {
    const changed = { promoted: [], demoted: [], forgotten: [] }
    // 1. promote
    for (const item of this.items) {
      if (item.level < 2 && item.weight >= this.options.promote[item.level]) {
        item.level += 1
        changed.promoted.push(item.text)
      }
    }
    // 2. demote / forget
    for (const item of [...this.items]) {
      if (item.level > 2) item.level = 2
      if (item.level > 0 && item.weight < this.options.demote[item.level]) {
        item.level -= 1
        changed.demoted.push(item.text)
      }
      if (item.level === 0 && item.weight <= 0) {
        this.items = this.items.filter((i) => i !== item)
        changed.forgotten.push(item.text)
      }
    }
    // 3. capacity: each store keeps its strongest, the rest spill down.
    for (let level = 0; level < 3; level += 1) {
      const bucket = this.items.filter((i) => i.level === level).sort((a, b) => b.weight - a.weight)
      const overflow = bucket.slice(this.options.sizes[level])
      for (const item of overflow) {
        if (level === 0) {
          this.items = this.items.filter((i) => i !== item)
          changed.forgotten.push(item.text)
        } else {
          item.level -= 1
          changed.demoted.push(item.text)
        }
      }
    }
    this.#relink()
    return changed
  }

  /** Items the current message touches, plus one hop of linked neighbours. */
  recall(query = '', limit = 6) {
    const q = norm(query)
    if (!q) return []
    const scored = this.items
      .map((item) => ({ item, score: overlap(item.text, query) + (item.tags.some((t) => q.includes(norm(t))) ? 0.3 : 0) }))
      .filter((row) => row.score > 0.05)
      .sort((a, b) => b.score * 0.6 + b.item.weight / 100 * 0.4 - (a.score * 0.6 + a.item.weight / 100 * 0.4))
      .slice(0, limit)
    const picked = new Map(scored.map((row) => [row.item.id, row.item]))
    for (const item of [...picked.values()]) {
      for (const id of item.links.slice(0, 2)) {
        const linked = this.items.find((i) => i.id === id)
        if (linked && !picked.has(linked.id)) picked.set(linked.id, linked)
      }
    }
    return [...picked.values()]
  }

  /** Compact prompt block: strongest facts first, never more than `budget`. */
  render({ query = '', budget = this.options.budget, perLevel = 8 } = {}) {
    const out = []
    const used = new Set()
    const push = (item, prefix) => {
      if (used.has(item.id)) return
      const line = `${prefix}${item.text}`
      if (out.join('\n').length + line.length > budget) return
      used.add(item.id)
      out.push(line)
    }
    const byLevel = (level) => this.items.filter((i) => i.level === level).sort((a, b) => b.weight - a.weight)
    for (const item of byLevel(2).slice(0, perLevel)) push(item, '• ')
    for (const item of byLevel(1).slice(0, perLevel)) push(item, '· ')
    for (const item of this.recall(query, perLevel).filter((i) => i.level === 0)) push(item, '~ ')
    return out.join('\n')
  }

  /** What the model should see as "how well I remember this person". */
  stats() {
    return {
      short: this.items.filter((i) => i.level === 0).length,
      mid: this.items.filter((i) => i.level === 1).length,
      long: this.items.filter((i) => i.level === 2).length,
      total: this.items.length,
    }
  }

  #relink() {
    for (const item of this.items) item.links = []
    for (let i = 0; i < this.items.length; i += 1) {
      for (let j = i + 1; j < this.items.length; j += 1) {
        const a = this.items[i]
        const b = this.items[j]
        const sharedTag = a.tags.some((t) => b.tags.includes(t))
        if (sharedTag || overlap(a.text, b.text) >= 0.34) {
          if (a.links.length < 4) a.links.push(b.id)
          if (b.links.length < 4) b.links.push(a.id)
        }
      }
    }
  }
}
