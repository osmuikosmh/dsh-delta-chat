import fs from 'node:fs'
import path from 'node:path'

/**
 * The 1.x plugin kept everything in one `config.json` under
 * `~/.dsh/delta-chat`. Those values are the user's taste, already tuned, so a
 * fresh 2.0 profile should start from them instead of from our fallbacks.
 * Pure functions: the caller decides where the settings land.
 */

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value)

/** 1.x stored quiet hours as whole hours (23/8); the core wants "HH:MM". */
function quietClock(value) {
  if (!isNumber(value)) return undefined
  const hour = ((Math.round(value) % 24) + 24) % 24
  return `${String(hour).padStart(2, '0')}:00`
}

/** 1.x allowed negative sessionTurns ("never rotate"); the core clamps to a number. */
function sessionTurns(value) {
  if (!isNumber(value)) return undefined
  if (value <= 0) return 200
  return Math.min(200, Math.max(2, Math.round(value)))
}

export function coreSettingsFromLegacy(config = {}) {
  const out = {}
  const put = (key, value) => {
    if (value !== undefined && value !== null && value !== '') out[key] = value
  }
  put('displayName', typeof config.displayName === 'string' ? config.displayName : undefined)
  if (isNumber(config.replyDebounceMs)) put('replyDebounceMs', config.replyDebounceMs)
  if (isNumber(config.careEveryMinutes)) put('wakeEveryMinutes', config.careEveryMinutes)
  if (isNumber(config.transcriptLimit)) put('transcriptLimit', config.transcriptLimit)
  if (isNumber(config.memoryChars)) put('memoryChars', config.memoryChars)
  if (isNumber(config.agentMaxTokens)) put('agentMaxTokens', config.agentMaxTokens)
  if (isNumber(config.agentTimeoutSeconds)) put('agentTimeoutSeconds', config.agentTimeoutSeconds)
  if (isNumber(config.sessionTurns)) put('sessionTurns', sessionTurns(config.sessionTurns))
  if (isNumber(config.continueRetries)) put('continueRetries', config.continueRetries)
  put('continueText', typeof config.continueText === 'string' ? config.continueText : undefined)
  put('quietStart', quietClock(config.quietStart))
  put('quietEnd', quietClock(config.quietEnd))
  if (isNumber(config.retryEveryMinutes)) put('retryEveryMinutes', config.retryEveryMinutes)
  if (isNumber(config.retryMax)) put('retryMax', config.retryMax)
  return out
}

export function deltaSettingsFromLegacy(config = {}) {
  const out = {}
  if (isNumber(config.pollIntervalMs)) out.pollIntervalMs = config.pollIntervalMs
  if (typeof config.selfStatus === 'string') out.selfStatus = config.selfStatus
  if (typeof config.avatarFile === 'string' && config.avatarFile) out.avatarFile = config.avatarFile
  if (isNumber(config.maxAttachmentMb)) out.maxAttachmentMb = config.maxAttachmentMb
  return out
}

export function legacyConfigPath(home) {
  return path.join(home, 'delta-chat', 'config.json')
}

export function readLegacyConfig(home) {
  // The migration keeps a copy next to the new data, so a profile whose old
  // directory is gone still seeds from the config the user had tuned.
  for (const file of [legacyConfigPath(home), path.join(home, 'ouk', 'legacy-config.json')]) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) || null
    } catch {}
  }
  return null
}

/**
 * Seed settings files that do not exist yet. Once a file exists the user owns
 * it: re-running never overwrites an edited value.
 */
export async function seedSettingsFromLegacy({ home, coreSettings, deltaSettings } = {}) {
  const config = readLegacyConfig(home)
  if (!config) return { seeded: false, reason: 'no-legacy-config' }
  const report = { seeded: true, core: false, delta: false }

  if (coreSettings && !fs.existsSync(coreSettings.file)) {
    const values = coreSettingsFromLegacy(config)
    if (Object.keys(values).length) {
      await coreSettings.save(values)
      report.core = true
    }
  }
  if (deltaSettings && !fs.existsSync(deltaSettings.file)) {
    const values = deltaSettingsFromLegacy(config)
    if (Object.keys(values).length) {
      await deltaSettings.save(values)
      report.delta = true
    }
  }
  return report
}
