import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'

export const MAX_STICKER_BYTES = 20 * 1024 * 1024

export function ensureStickers(state) {
  if (!Array.isArray(state.stickers)) state.stickers = []
  else state.stickers = state.stickers.filter((item) => item && typeof item === 'object' && item.id && item.file)
  return state.stickers
}

function imageExtension(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return '.png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg'
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString('ascii').startsWith('GIF8')) return '.gif'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp'
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString('ascii') === 'BM') return '.bmp'
  return ''
}

function cleanLine(value, limit) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit)
}

function cleanTags(tags) {
  if (!Array.isArray(tags)) return []
  const out = []
  for (const tag of tags) {
    const value = cleanLine(tag, 24)
    if (value && !out.includes(value)) out.push(value)
    if (out.length >= 10) break
  }
  return out
}

function stickerRoot(core) {
  return path.join(core.root, 'stickers')
}

export function stickerFile(core, sticker) {
  return path.join(stickerRoot(core), String(sticker.file))
}

function inside(root, target) {
  return target === root || target.startsWith(root + path.sep)
}

export async function addSticker(core, { path: sourcePath, workspace, name = '', tags = [], note = '' } = {}) {
  const root = await fsp.realpath(String(workspace || '')).catch(() => '')
  if (!root) throw new Error('当前会话没有可用的工作区')
  const raw = String(sourcePath || '').trim()
  if (!raw) throw new Error('需要表情包的路径')
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw)
  const real = await fsp.realpath(candidate).catch(() => '')
  if (!real) throw new Error('找不到这张图片')
  if (!inside(root, real)) throw new Error('只能收藏自己工作区里的图片')
  const stat = await fsp.stat(real)
  if (!stat.isFile()) throw new Error('这不是一个图片文件')
  if (!stat.size || stat.size > MAX_STICKER_BYTES) throw new Error('表情包要小于 20MB')
  const bytes = await fsp.readFile(real)
  const ext = imageExtension(bytes)
  if (!ext) throw new Error('只支持 png、jpg、gif、webp、bmp 图片')
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
  const list = ensureStickers(core.state)
  const duplicate = list.find((item) => item.sha256 === sha256)
  if (duplicate) {
    const file = stickerFile(core, duplicate)
    const exists = await fsp.access(file).then(() => true).catch(() => false)
    if (exists) {
      let changed = false
      const nextName = cleanLine(name, 80)
      const nextTags = cleanTags(tags)
      const nextNote = cleanLine(note, 200)
      if (nextName) { duplicate.name = nextName; changed = true }
      if (nextTags.length) { duplicate.tags = nextTags; changed = true }
      if (nextNote) { duplicate.note = nextNote; changed = true }
      if (changed) await core.save()
      return { sticker: duplicate, duplicate: true }
    }
    const index = list.indexOf(duplicate)
    if (index >= 0) list.splice(index, 1)
  }
  let id = ''
  do id = `s-${crypto.randomBytes(4).toString('hex')}`
  while (list.some((item) => item.id === id))
  const fallbackName = cleanLine(path.basename(real, path.extname(real)), 80) || '表情包'
  const file = `${id}${ext}`
  await fsp.mkdir(stickerRoot(core), { recursive: true })
  await fsp.writeFile(path.join(stickerRoot(core), file), bytes)
  const sticker = {
    id,
    name: cleanLine(name, 80) || fallbackName,
    tags: cleanTags(tags),
    note: cleanLine(note, 200),
    file,
    ext,
    sha256,
    size: bytes.length,
    addedAt: Date.now(),
  }
  list.push(sticker)
  await core.save()
  return { sticker, duplicate: false }
}

export function listStickers(core, query = '', limit = 30) {
  const list = ensureStickers(core.state)
  const needle = cleanLine(query, 80).toLowerCase()
  const matched = needle
    ? list.filter((item) => {
      const haystack = [item.name, item.note, ...(Array.isArray(item.tags) ? item.tags : [])]
        .map((value) => String(value || '').toLowerCase())
        .join('\n')
      return haystack.includes(needle)
    })
    : list.slice()
  matched.sort((a, b) => Number(b.addedAt || 0) - Number(a.addedAt || 0))
  return matched.slice(0, Math.min(100, Math.max(1, Number(limit) || 30)))
}

export function findSticker(core, ref = '') {
  const wanted = cleanLine(ref, 80)
  if (!wanted) return null
  const list = ensureStickers(core.state)
  const byId = list.find((item) => String(item.id) === wanted)
  if (byId) return byId
  const lower = wanted.toLowerCase()
  return list.find((item) => String(item.name || '').toLowerCase() === lower) || null
}

export async function removeSticker(core, ref = '') {
  const sticker = findSticker(core, ref)
  if (!sticker) return null
  const list = ensureStickers(core.state)
  const index = list.indexOf(sticker)
  if (index >= 0) list.splice(index, 1)
  await core.save()
  await fsp.rm(stickerFile(core, sticker), { force: true }).catch(() => {})
  return sticker
}
