import fs from 'node:fs'

import {
  TRANSLATE_RULES,
  COMPRESS_RULES,
  splitForTranslation,
  stripMarkdown,
  looksEnglish,
} from './persona.js'
import { utilityCallConfig } from './model-call.js'

const MAX_TOKENS = 8000

/**
 * The persona and limits files are written in Chinese; the model reads a
 * cached English rendering (persona.en.md / limits.en.md) regenerated only
 * when the source file changes. Translation runs in the background on the
 * utility model and never blocks a chat turn.
 */
export function createTranslator({ ctx, core, logger }) {
  let translating = false
  let error = null
  let progress = null

  const llmOf = () => {
    try { return ctx?.get?.('llm') || null } catch { return null }
  }

  async function ask(prompt, { maxTokens = MAX_TOKENS } = {}) {
    const llm = llmOf()
    if (!llm?.stream) throw new Error('没有可用的语言模型')
    const selection = (await core.resolveUtilitySelection?.()) || core.utilityFor(core.defaultSelection())
    const config = await utilityCallConfig(llm, selection)
    if (!config) throw new Error('没有配置模型')
    const stream = llm.stream({
      ...config,
      system: '',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens,
      temperature: 0,
      purpose: 'ouk-translate',
    })
    const iterable = stream && typeof stream[Symbol.asyncIterator] === 'function' ? stream : await stream
    let text = ''
    const streamedBlocks = new Set()
    let blockIndex = 0
    for await (const chunk of iterable) {
      if (!chunk) continue
      if (chunk.type === 'text-delta') {
        text += String(chunk.text ?? chunk.delta?.text ?? '')
        streamedBlocks.add(chunk.index ?? blockIndex)
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
        const index = chunk.index ?? blockIndex
        if (!streamedBlocks.has(index)) text += String(chunk.block.text || '')
      } else if (chunk.type === 'block-start') {
        blockIndex = chunk.index ?? blockIndex
      }
    }
    return text.trim()
  }

  function splitInHalf(text) {
    const body = String(text || '')
    const middle = Math.floor(body.length / 2)
    const window = Math.floor(body.length * 0.25)
    const from = Math.max(1, middle - window)
    const to = Math.min(body.length - 1, middle + window)
    const zone = body.slice(from, to)
    const cuts = [/\n\s*\n/g, /\n/g, /[.!?。！？]\s/g, /\s/g]
    for (const cut of cuts) {
      let best = -1
      let match
      while ((match = cut.exec(zone))) best = match.index + match[0].length
      if (best > 0) {
        const at = from + best
        if (at > 40 && body.length - at > 40) return [body.slice(0, at), body.slice(at)]
      }
    }
    const at = Math.max(1, middle)
    return [body.slice(0, at), body.slice(at)]
  }

  async function translateChunk(chunk, { kind, index, total, depth = 0 }) {
    const header = total > 1 ? `(part ${index + 1}/${total}; translate only this part)\n\n` : ''
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const nudge = attempt > 1
        ? '\n\n(The previous answer was empty, cut short, or still in Chinese. Translate this part completely into English, do not omit anything.)'
        : ''
      const text = await ask(`${TRANSLATE_RULES}\n\n${header}---\n\n${chunk}${nudge}`)
      if (text && text.length >= chunk.length * 0.5 && looksEnglish(text)) return text
      core.audit('prompt.translate_retry', { kind, index: index + 1, attempt, chars: text.length })
    }
    if (chunk.length > 160 && depth < 6) {
      const [left, right] = splitInHalf(chunk)
      if (left.trim() && right.trim()) {
        core.audit('prompt.translate_split', { kind, index: index + 1, depth: depth + 1, chars: chunk.length })
        const first = await translateChunk(left, { kind, index, total, depth: depth + 1 })
        const second = await translateChunk(right, { kind, index, total, depth: depth + 1 })
        return `${first}\n\n${second}`
      }
    }
    throw new Error(`第 ${index + 1} 段翻译失败（连续返回空或被截断）`)
  }

  async function compressText(source, kind) {
    const chunks = splitForTranslation(source)
    const out = []
    for (let index = 0; index < chunks.length; index += 1) {
      const text = await ask(`${COMPRESS_RULES}\n\n---\n\n${chunks[index]}`)
      const ratio = text.length / Math.max(1, chunks[index].length)
      if (!text || !looksEnglish(text) || ratio < 0.45 || ratio > 1.1) {
        core.audit('prompt.compress_fallback', { kind, index: index + 1, ratio: Number(ratio.toFixed(2)) })
        out.push(chunks[index])
      } else {
        out.push(text)
      }
    }
    return out.join('\n\n').trim()
  }

  async function translate({ force = false } = {}) {
    if (translating) return false
    const jobs = []
    if (force || core.prompts.needsEnglish()) {
      const source = core.prompts.rawStyle()
      if (source) jobs.push({ kind: 'persona', source, stamp: core.prompts.sourceStamp(), save: (text, stamp) => core.prompts.saveEnglish(text, stamp) })
    }
    if (force || core.prompts.needsLimitsEnglish()) {
      const source = core.prompts.rawLimits()
      if (source) jobs.push({ kind: 'limits', source, stamp: core.prompts.limitsSourceStamp(), save: (text, stamp) => core.prompts.saveLimitsEnglish(text, stamp) })
    }
    if (!jobs.length) return false
    translating = true
    error = null
    const prepared = jobs.map((job) => ({ ...job, chunks: splitForTranslation(job.source) }))
    const total = prepared.reduce((sum, job) => sum + job.chunks.length + 1, 0)
    let done = 0
    progress = { done, total, percent: 0 }
    core.emitChange('prompts', { translating: true, progress: { ...progress } })
    let paused = false
    try {
      if (typeof core.setSoftEnabled === 'function') {
        paused = true
        await core.setSoftEnabled(false)
      }
      for (const job of prepared) {
        const chunks = job.chunks
        core.audit('prompt.translate_start', { kind: job.kind, chars: job.source.length, chunks: chunks.length })
        const out = []
        for (let index = 0; index < chunks.length; index += 1) {
          const translated = await translateChunk(chunks[index], { kind: job.kind, index, total: chunks.length })
          out.push(translated)
          core.audit('prompt.translate_chunk', { kind: job.kind, index: index + 1, chars: translated.length })
          done += 1
          progress = { done, total, percent: total ? done / total : 1 }
          core.emitChange('prompts', { translating: true, progress: { ...progress } })
        }
        const faithful = out.join('\n\n').trim()
        if (faithful.length < 20) throw new Error('翻译结果为空')
        const compressed = await compressText(faithful, job.kind)
        // The persona speaks English now, so a literal "speak Chinese" line
        // would switch the whole voice back; translate that word too.
        const text = stripMarkdown(compressed).replace(/\bChinese\b/g, 'English')
        if (!looksEnglish(text)) throw new Error('翻译结果仍含中文')
        const ratio = text.length / Math.max(1, job.source.length)
        if (ratio < 0.35) throw new Error(`翻译结果明显被截断：原文 ${job.source.length}，结果 ${text.length}`)
        job.save(text, job.stamp)
        done += 1
        progress = { done, total, percent: total ? done / total : 1 }
        core.emitChange('prompts', { translating: true, progress: { ...progress } })
        core.audit('prompt.translate', { kind: job.kind, chars: text.length, ratio: Number(ratio.toFixed(2)) })
      }
      core.emitChange('prompts', { translated: true, progress: { done: total, total, percent: 1 } })
      return true
    } catch (err) {
      error = String(err?.message || err)
      core.audit('prompt.translate_failed', { error })
      throw err
    } finally {
      if (paused && typeof core.setSoftEnabled === 'function') {
        await core.setSoftEnabled(true).catch((err) => logger?.warn?.(`[ouk] translate resume: ${err?.message || err}`))
      }
      translating = false
      progress = null
      core.emitChange('prompts', { translating: false })
    }
  }

  function statMs(file) {
    try { return fs.statSync(file).mtimeMs } catch { return null }
  }

  function status() {
    const paths = core.prompts.paths()
    return {
      needsEnglish: core.prompts.needsEnglish(),
      needsLimitsEnglish: core.prompts.needsLimitsEnglish(),
      translating,
      error,
      progress: progress ? { ...progress } : null,
      updatedAt: statMs(paths.english),
      limitsUpdatedAt: statMs(paths.limitsEnglish),
      path: paths.english,
      limitsPath: paths.limitsEnglish,
    }
  }

  /** Start a background translation if the cache is stale (or force it). */
  function kick({ force = false } = {}) {
    if (translating) return false
    if (!force && !core.prompts.needsEnglish() && !core.prompts.needsLimitsEnglish()) return false
    translate({ force }).catch((err) => {
      logger?.warn?.(`[ouk] translate: ${err?.message || err}`)
    })
    return true
  }

  return { translate, status, kick }
}
