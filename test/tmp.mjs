import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Test scratch lives under ~/temp by default: the user's home stays clean and
// failed runs are easy to inspect. Override with OUK_TMP.
export const TMP_ROOT = process.env.OUK_TMP || path.join(os.homedir(), 'temp')

const DAY = 24 * 60 * 60 * 1000

/** Old scratch from previous runs (a day old) is removed on the next run. */
function prune() {
  let entries = []
  try { entries = fs.readdirSync(TMP_ROOT, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^(ouk-|dc-|dsh-dc-)/.test(entry.name)) continue
    const full = path.join(TMP_ROOT, entry.name)
    try {
      if (Date.now() - fs.statSync(full).mtimeMs > DAY) fs.rmSync(full, { recursive: true, force: true })
    } catch {}
  }
}

export function tempDir(prefix = 'ouk-') {
  fs.mkdirSync(TMP_ROOT, { recursive: true })
  prune()
  return fs.mkdtempSync(path.join(TMP_ROOT, prefix))
}
