import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

// QQ accepts direct file_data uploads only up to 5 MB. Keep a margin for
// base64/JSON overhead and for servers that count the encoded body.
export const DIRECT_UPLOAD_LIMIT = 5 * 1024 * 1024
export const IMAGE_UPLOAD_TARGET_BYTES = 4 * 1024 * 1024
const SHRINKABLE = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/bmp'])
const STEPS = [
  ['2560x2560', '90'],
  ['2048x2048', '85'],
  ['1600x1600', '82'],
  ['1280x1280', '80'],
  ['1024x1024', '80'],
  ['1024x1024', '70'],
  ['768x768', '70'],
]

export function shouldShrinkImage({ mime, bytes, limit = IMAGE_UPLOAD_TARGET_BYTES } = {}) {
  return SHRINKABLE.has(String(mime || '').toLowerCase())
    && Number(bytes) > Number(limit)
}

/**
 * Re-encode a large image as JPEG, shrinking dimensions and quality until it
 * fits the direct-upload target. Returns a new file in `outDir`.
 */
export async function shrinkImage(file, { outDir, targetBytes = IMAGE_UPLOAD_TARGET_BYTES, run = runFile, timeoutMs = 60_000 } = {}) {
  if (!outDir) throw new Error('图片压缩缺少临时目录')
  await fsp.mkdir(outDir, { recursive: true })
  const base = path.parse(path.basename(file)).name.replace(/[^\w.\-\u4e00-\u9fff]+/g, '_') || 'image'
  const out = path.join(outDir, `${base}-${randomUUID().slice(0, 8)}.jpg`)
  let lastSize = 0
  try {
    for (const [box, quality] of STEPS) {
      await run('magick', [
        file,
        '-auto-orient',
        '-background', 'white',
        '-alpha', 'remove',
        '-alpha', 'off',
        '-resize', `${box}>`,
        '-quality', quality,
        '-strip',
        out,
      ], { timeout: timeoutMs, maxBuffer: 1024 * 1024 })
      const stat = await fsp.stat(out)
      lastSize = stat.size
      if (stat.size <= targetBytes) return { path: out, bytes: stat.size, name: `${base}.jpg`, mime: 'image/jpeg' }
    }
  } catch (error) {
    await fsp.rm(out, { force: true }).catch(() => {})
    throw new Error(`图片压缩失败：${String(error?.message || error).replace(/\s+/g, ' ').slice(0, 160)}`)
  }
  await fsp.rm(out, { force: true }).catch(() => {})
  throw new Error(`图片压缩后仍有 ${Math.ceil(lastSize / 1024 / 1024)}MB，无法直接上传`)
}
