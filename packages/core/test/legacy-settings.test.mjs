import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const { coreSettingsFromLegacy, deltaSettingsFromLegacy, seedSettingsFromLegacy } = await import('../lib/legacy-settings.js')
const { OukCore } = await import('../lib/core.js')

const LEGACY = {
  displayName: '深酱',
  replyDebounceMs: 0,
  careEveryMinutes: 20,
  transcriptLimit: 16,
  memoryChars: 3000,
  agentMaxTokens: 8000,
  agentTimeoutSeconds: 600,
  sessionTurns: -120,
  continueRetries: 5,
  continueText: 'continue',
  quietStart: 23,
  quietEnd: 8,
  retryEveryMinutes: 30,
  retryMax: 8,
  pollIntervalMs: 2500,
  selfStatus: 'Neko~',
  avatarFile: 'avatar.png',
  maxAttachmentMb: 50,
  model: 'group/smart-split',
  proactive: true,
}

test('1.x values map onto the 2.0 keys, with the odd ones translated', () => {
  const core = coreSettingsFromLegacy(LEGACY)
  assert.equal(core.displayName, '深酱')
  assert.equal(core.wakeEveryMinutes, 20)
  assert.equal(core.sessionTurns, 200, 'negative sessionTurns means "never rotate"')
  assert.equal(core.quietStart, '23:00', 'hours become HH:MM')
  assert.equal(core.quietEnd, '08:00')
  assert.equal(core.model, undefined, 'model selection is not a core setting')
  assert.equal(deltaSettingsFromLegacy(LEGACY).pollIntervalMs, 2500)
  assert.equal(deltaSettingsFromLegacy(LEGACY).maxAttachmentMb, 50)
})

test('a fresh core seeds its settings from the legacy config once', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ouk-legacy-settings-'))
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'delta-chat'), { recursive: true })
  fs.writeFileSync(path.join(home, 'delta-chat', 'config.json'), JSON.stringify(LEGACY))

  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  assert.equal(core.setting('displayName'), '深酱')
  assert.equal(core.setting('quietStart'), '23:00')
  assert.equal(core.setting('continueText'), 'continue')
  assert.ok(fs.existsSync(path.join(home, 'ouk', 'settings.json')))

  // Editing the legacy file later must not stomp the user's 2.0 settings.
  const edited = { ...LEGACY, displayName: '后来改的' }
  fs.writeFileSync(path.join(home, 'delta-chat', 'config.json'), JSON.stringify(edited))
  const again = new OukCore({ logger: { warn() {} } })
  await again.start()
  assert.equal(again.setting('displayName'), '深酱')
  await core.stop()
  await again.stop()
})

test('seeding is skipped when no legacy config exists', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ouk-legacy-none-'))
  const report = await seedSettingsFromLegacy({ home, coreSettings: { file: path.join(home, 'nope.json'), save() {} } })
  assert.equal(report.seeded, false)
  assert.equal(report.reason, 'no-legacy-config')
})
