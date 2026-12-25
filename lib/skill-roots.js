import os from 'node:os'
import path from 'node:path'

/**
 * Directories whose skill files are safe to read during a normal session.
 * These mirror the DSH user skill roots and the shared Agent skill root.
 */
export function skillReadRoots({ env = process.env, home = os.homedir() } = {}) {
  const dshHome = String(env.DSH_HOME || path.join(home, '.dsh')).trim()
  const agentsHome = String(env.DSH_AGENTS_HOME || path.join(home, '.agents')).trim()
  const roots = [
    path.resolve(dshHome, 'skills'),
    path.resolve(agentsHome, 'skills'),
  ]
  const bundled = String(env.DSH_BUNDLED_SKILL_DIR || '').trim()
  if (bundled) roots.push(path.resolve(bundled))
  return [...new Set(roots)]
}
