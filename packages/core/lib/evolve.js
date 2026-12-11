import fs from 'node:fs'
import path from 'node:path'

/**
 * The AI's own notebook: short, reusable rules it learned from experience
 * ("what actually lands", "what reads as clingy", "what I should never do
 * again"). It is not user memory and not the persona: it is the character's
 * self-improvement, editable by the model and readable every turn.
 *
 * File format: one rule per line, `- YYYY-MM-DD text`. Old snapshots are kept
 * under `history/` so a bad self-edit can be reverted.
 */

export const EVOLVE_FILE = 'evolve.md'
export const EVOLVE_HISTORY_DIR = 'history'
const HISTORY_KEEP = 5

const LINE = /^\s*[-*]\s*(?:\((\d{4}-\d{2}-\d{2})\)\s*)?(.+?)\s*$/

export function today() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function parseRules(text) {
  const out = []
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = raw.match(LINE)
    if (!m) continue
    const body = m[2].replace(/\s+/g, ' ').trim()
    if (!body) continue
    out.push({ date: m[1] || '', text: body })
  }
  return out
}

export function formatRules(rules) {
  if (!rules.length) return ''
  const head = '# What I have learned\n\n'
  return head + rules.map((r) => `- ${r.date ? `(${r.date}) ` : ''}${r.text}`).join('\n') + '\n'
}

/** Cheap near-duplicate check: share of character bigrams in common. */
export function similar(a, b) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return 0
  if (x === y) return 1
  const grams = (s) => {
    const set = new Set()
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2))
    return set
  }
  const gx = grams(x)
  const gy = grams(y)
  let shared = 0
  for (const g of gx) if (gy.has(g)) shared += 1
  return shared / Math.min(gx.size, gy.size)
}

function fit(rules, capChars) {
  const cap = Math.max(200, Number(capChars) || 1200)
  let list = rules.slice()
  const size = () => formatRules(list).length
  while (list.length > 1 && size() > cap) list.shift()
  return list
}

/**
 * Applies a reflection result to the notebook. `add` entries are merged in
 * (dropping near-duplicates), `remove` entries drop matching rules. The
 * notebook is capped so it can never crowd out the conversation.
 */
export function mergeRules(rules, { add = [], remove = [] } = {}, capChars = 1200) {
  let list = rules.slice()
  for (const raw of remove) {
    const text = String(raw || '').trim()
    if (!text) continue
    list = list.filter((r) => similar(r.text, text) < 0.55)
  }
  for (const raw of add) {
    const text = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 240)
    if (text.length < 4) continue
    if (list.some((r) => similar(r.text, text) >= 0.6)) continue
    list.push({ date: today(), text })
  }
  return fit(list, capChars)
}

export class EvolveBook {
  constructor({ dir, capChars = 1200, logger }) {
    this.dir = dir
    this.capChars = capChars
    this.logger = logger
  }

  #file() {
    return path.join(this.dir, EVOLVE_FILE)
  }

  read() {
    try {
      return fs.readFileSync(this.#file(), 'utf8')
    } catch {
      return ''
    }
  }

  rules() {
    return parseRules(this.read())
  }

  stamp() {
    try {
      const s = fs.statSync(this.#file())
      return `${s.mtimeMs}:${s.size}`
    } catch {
      return ''
    }
  }

  #snapshot() {
    const text = this.read()
    if (!text.trim()) return
    try {
      const dir = path.join(this.dir, EVOLVE_HISTORY_DIR)
      fs.mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      fs.writeFileSync(path.join(dir, `${stamp}-evolve.md`), text)
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('-evolve.md')).sort()
      for (const old of files.slice(0, Math.max(0, files.length - HISTORY_KEEP))) {
        try { fs.unlinkSync(path.join(dir, old)) } catch {}
      }
    } catch (error) {
      this.logger?.warn?.(`[delta-chat] evolve snapshot failed: ${error?.message || error}`)
    }
  }

  write(rules) {
    this.#snapshot()
    const text = formatRules(rules)
    fs.mkdirSync(this.dir, { recursive: true })
    fs.writeFileSync(this.#file(), text, 'utf8')
    return text
  }

  add(text) {
    return mergeRules(this.rules(), { add: [text] }, this.capChars).filter((r) => r.text)
  }

  apply({ add = [], remove = [] }) {
    const before = this.rules()
    const after = mergeRules(before, { add, remove }, this.capChars)
    this.write(after)
    return { before: before.length, after: after.length, rules: after }
  }
}
export const MANAGED_START = '<!-- self-evolve:start -->'
export const MANAGED_END = '<!-- self-evolve:end -->'

/** Rules inside the managed block of a per-user persona file. */
export function extractManaged(text) {
  const src = String(text || '')
  const start = src.indexOf(MANAGED_START)
  const end = src.indexOf(MANAGED_END)
  if (start < 0 || end < 0 || end <= start) return []
  return parseRules(src.slice(start + MANAGED_START.length, end))
}

/**
 * Rewrites only the managed block of a persona file, leaving everything the
 * user wrote byte-for-byte alone. Creates the block at the end when missing.
 */
export function replaceManaged(text, rules) {
  const src = String(text || '')
  const block = `${MANAGED_START}\n## 自己改的（自我进化）\n${formatRules(rules).replace(/^# What I have learned\n\n/, '')}${MANAGED_END}`
  const start = src.indexOf(MANAGED_START)
  const end = src.indexOf(MANAGED_END)
  if (start >= 0 && end > start) {
    return `${src.slice(0, start)}${block}${src.slice(end + MANAGED_END.length)}`.trim() + '\n'
  }
  const base = src.trim()
  return `${base ? `${base}\n\n` : ''}${block}\n`
}

