/**
 * Search the raw session transcripts DSH keeps on disk.
 *
 * The chat agent's own memory only holds what it chose to remember; this looks
 * at the original logs, so an exact string the person once said (a path, a
 * GUID, a stack trace, a typo) can still be found weeks later.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import readline from 'node:readline'

const SESSION_FILE = 'session.v4.jsonl.zstd'
const PLAIN_FILE = 'session.v4.jsonl.zstd.orig'

function textOf(message) {
  if (!message || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

function clip(text, max = 180) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/** Every session folder DSH wrote for one workspace, newest first. */
function sessionFolders(root, match) {
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (!match(entry.name)) continue
    const dir = path.join(root, entry.name)
    let sessions = []
    try { sessions = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const base = path.join(dir, session.name)
      const zstd = path.join(base, SESSION_FILE)
      const plain = path.join(base, PLAIN_FILE)
      let file = null
      try {
        const z = fs.statSync(zstd)
        file = { path: zstd, zstd: true, mtime: z.mtimeMs }
      } catch {
        try {
          const p = fs.statSync(plain)
          file = { path: plain, zstd: false, mtime: p.mtimeMs }
        } catch {}
      }
      if (file) out.push({ id: session.name, cwd: dir, ...file })
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

function linesOf(file) {
  if (!file.zstd) return fs.createReadStream(file.path, { encoding: 'utf8' })
  const child = spawn('zstd', ['-dc', file.path], { stdio: ['ignore', 'pipe', 'ignore'] })
  return child.stdout.setEncoding('utf8')
}

/**
 * @returns {Promise<Array<{sessionId, cwd, role, at, snippet}>>}
 */
export async function searchSessions({ root, query, limit = 8, sinceDays = 90, workspace = '', matchDir = null } = {}) {
  const needle = String(query || '').trim().toLowerCase()
  if (!needle) return []
  const home = root || path.join(os.homedir(), '.dsh', 'sessions')
  const cutoff = sinceDays > 0 ? Date.now() - sinceDays * 86_400_000 : 0
  const dirMatch = matchDir || ((name) => name.includes('delta-chat'))
  const files = sessionFolders(home, dirMatch).filter((file) => !cutoff || file.mtime >= cutoff)
  const out = []
  const seen = new Set()
  const started = Date.now()
  for (const file of files) {
    if (out.length >= limit) break
    if (Date.now() - started > 15_000) break
    let header = null
    try {
      const rl = readline.createInterface({ input: linesOf(file), crlfDelay: Infinity })
      for await (const line of rl) {
        if (!line || line[0] !== '{') continue
        let record = null
        try { record = JSON.parse(line) } catch { continue }
        if (record.type === 'session') {
          header = record
          if (workspace && record.cwd && path.resolve(record.cwd) !== path.resolve(workspace)) break
          continue
        }
        if (!/message$/.test(String(record.type || ''))) continue
        const text = textOf(record.data?.message)
        if (!text) continue
        const at = text.toLowerCase().indexOf(needle)
        if (at < 0) continue
        const key = `${file.id}:${at}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({
          sessionId: file.id,
          cwd: header?.cwd || file.cwd,
          role: record.type.startsWith('user') ? 'user' : record.type.startsWith('assistant') ? 'assistant' : String(record.type).split('/')[0],
          at: Number(record.time) || file.mtime,
          snippet: clip(`${at > 40 ? '…' : ''}${text.slice(Math.max(0, at - 40), at + needle.length + 80)}`),
        })
        if (out.length >= limit) break
      }
    } catch {}
    finally {}
  }
  return out
}
