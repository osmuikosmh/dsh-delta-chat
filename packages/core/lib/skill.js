import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The kernel's own development guide, shipped as a skill so "创造模式" (and
 * any other agent) can read the adapter contract while building a transport.
 * Registering it as a provider ties the skill to the plugin lifecycle: it
 * appears when the bundle is installed and disappears when it is removed.
 */

const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'ouk-adapter-dev')
const SKILL_FILE = path.join(SKILL_DIR, 'SKILL.md')
const NAME = 'ouk-adapter-dev'
const DESCRIPTION = 'Build, extend, or debug Ouk (dsh-ouk-core) kernel plugins and chat adapters — a new transport (QQ, WeChat, Telegram), a new kernel tool or setting, the settings page, or a bug in the Delta Chat adapter. Use when the task touches packages/core, packages/delta, adapter contracts, ouk_* tools, or the Ouk settings UI.'

export function oukSkillProvider() {
  const candidate = {
    name: NAME,
    description: DESCRIPTION,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: 'dsh-ouk-core',
    source: 'bundled',
    resourceBase: { kind: 'directory', path: SKILL_DIR },
    rank: 40,
    locator: SKILL_FILE,
  }
  return {
    name: 'dsh-ouk-core',
    list: () => Promise.resolve([candidate]),
    async get() {
      return {
        name: NAME,
        description: DESCRIPTION,
        invocation: candidate.invocation,
        provider: candidate.provider,
        source: candidate.source,
        resourceBase: candidate.resourceBase,
        content: await readFile(SKILL_FILE, 'utf8'),
      }
    },
  }
}

/** Register on whatever ctx owns `skills`; returns the disposer when there is one. */
export function registerOukSkill(scope, { logger = null } = {}) {
  const skills = scope?.skills
  if (!skills?.registerProvider) return null
  try {
    return skills.registerProvider(() => oukSkillProvider())
  } catch (error) {
    logger?.warn?.(`[ouk] skill: ${error?.message || error}`)
    return null
  }
}
