import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

/** Delta-specific knobs: they describe this mailbox, not the core's habits. */
export const DELTA_SETTINGS = [
  { key: 'pollIntervalMs', label: '收消息间隔（毫秒）', kind: 'number', fallback: 2500, min: 500, max: 60_000 },
  { key: 'selfStatus', label: '签名/状态', kind: 'text', fallback: '' },
  { key: 'avatarFile', label: '头像文件名（放数据目录）', kind: 'text', fallback: 'avatar.png' },
  { key: 'seenPingSeconds', label: '假装在线：多久刷新一次（秒，0=关）', kind: 'number', fallback: 20, min: 0, max: 600 },
  { key: 'maxAttachmentMb', label: '附件上限（MB）', kind: 'number', fallback: 50, min: 1, max: 1000 },
]

const BY_KEY = new Map(DELTA_SETTINGS.map((item) => [item.key, item]))

function coerce(spec, value) {
  if (spec.kind === 'number') {
    const number = Number(value)
    if (!Number.isFinite(number)) return spec.fallback
    return Math.min(spec.max ?? number, Math.max(spec.min ?? number, Math.round(number)))
  }
  return String(value ?? spec.fallback)
}

export class AdapterSettings {
  constructor(file) {
    this.file = file
    this.values = {}
    try { this.values = JSON.parse(fs.readFileSync(file, 'utf8')) || {} } catch { this.values = {} }
  }

  load() {
    try { this.values = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {} } catch { this.values = {} }
    return this
  }

  get(key) {
    const spec = BY_KEY.get(key)
    if (!spec) return undefined
    return coerce(spec, this.values[key] ?? spec.fallback)
  }

  all() {
    const values = {}
    for (const spec of DELTA_SETTINGS) values[spec.key] = this.get(spec.key)
    return values
  }

  async save(patch = {}) {
    for (const [key, value] of Object.entries(patch)) {
      const spec = BY_KEY.get(key)
      if (!spec) continue
      this.values[key] = coerce(spec, value)
    }
    await fsp.mkdir(path.dirname(this.file), { recursive: true })
    const temporary = `${this.file}.tmp`
    await fsp.writeFile(temporary, JSON.stringify(this.values, null, 2))
    await fsp.rename(temporary, this.file)
    return this.all()
  }
}
