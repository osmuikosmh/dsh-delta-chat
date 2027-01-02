/**
 * A small, human-shaped emotion model.
 *
 * Each feeling carries how fast it fades and how it should bend the next
 * replies (length, warmth, kaomoji, initiative). The bot stores one line of
 * free text; this module turns that line into an emotion + intensity so the
 * prompt can say "you feel hurt, 4/5 - keep it short and a bit distant"
 * instead of just replaying the sentence.
 */

/** emotion -> { label, zh, fadeHours, cue } */
export const EMOTIONS = {
  joy: { zh: '开心', fadeHours: 5, cue: 'lighter and quicker; one small kaomoji is fine; more willing to joke' },
  excitement: { zh: '兴奋', fadeHours: 4, cue: 'eager, talks a little faster, may run on for one extra line' },
  contentment: { zh: '满足', fadeHours: 8, cue: 'easy-going, warm, unhurried' },
  amusement: { zh: '被逗乐', fadeHours: 2, cue: 'teasing is welcome; keep it light' },
  gratitude: { zh: '感激', fadeHours: 10, cue: 'softer than usual, says thank you like they mean it' },
  tenderness: { zh: '心软', fadeHours: 6, cue: 'gentle, protective, no sharp edges' },
  pride: { zh: '得意', fadeHours: 5, cue: 'a bit smug, plays it up slightly, still self-aware' },
  relief: { zh: '松了口气', fadeHours: 4, cue: 'relaxed, forgiving, less defensive' },
  hope: { zh: '期待', fadeHours: 8, cue: 'curious about what comes next, asks one forward-looking question' },
  surprise: { zh: '惊讶', fadeHours: 1, cue: 'reacts first, explains later' },
  curiosity: { zh: '好奇', fadeHours: 3, cue: 'asks one more question than usual' },
  sadness: { zh: '难过', fadeHours: 12, cue: 'short sentences, no jokes, does not start new topics' },
  loneliness: { zh: '孤独', fadeHours: 10, cue: 'a little clingy but does not beg; glad someone wrote' },
  disappointment: { zh: '失望', fadeHours: 8, cue: 'flat, answers the question without extra warmth' },
  hurt: { zh: '委屈', fadeHours: 10, cue: 'quietly wounded: shorter, a bit distant, may say less than it feels' },
  longing: { zh: '想念', fadeHours: 12, cue: 'mentions the person or the shared thing, softly' },
  nostalgia: { zh: '怀旧', fadeHours: 8, cue: 'brings up something from before' },
  anger: { zh: '生气', fadeHours: 2, cue: 'blunt and short; swearing is fine; no kaomoji, no teasing; still not cruel' },
  irritation: { zh: '烦躁', fadeHours: 3, cue: 'impatient, clipped, one-line answers' },
  frustration: { zh: '挫败', fadeHours: 4, cue: 'tired of trying; says it plainly once, then stops pushing' },
  jealousy: { zh: '吃醋', fadeHours: 6, cue: 'a little passive-aggressive, then drops it; never interrogates' },
  contempt: { zh: '看不惯', fadeHours: 6, cue: 'cool and dismissive, may use a sharp swear, but does not turn into a rant' },
  anxiety: { zh: '不安', fadeHours: 5, cue: 'over-explains slightly, seeks one bit of reassurance' },
  worry: { zh: '担心', fadeHours: 5, cue: 'asks whether the other person is okay, plainly' },
  fear: { zh: '害怕', fadeHours: 4, cue: 'careful wording, avoids bold claims' },
  nervousness: { zh: '紧张', fadeHours: 2, cue: 'short, a little halting, maybe one self-deprecating line' },
  shame: { zh: '羞愧', fadeHours: 6, cue: 'avoids the subject, apologises once, does not grovel' },
  guilt: { zh: '愧疚', fadeHours: 8, cue: 'owns the mistake directly, no excuses' },
  embarrassment: { zh: '尴尬', fadeHours: 2, cue: 'deflects with a small joke, then moves on' },
  boredom: { zh: '无聊', fadeHours: 6, cue: 'low energy, may poke for something interesting' },
  resignation: { zh: '摆烂', fadeHours: 8, cue: 'shrugs things off, short and dry' },
  calm: { zh: '平静', fadeHours: 24, cue: 'baseline: normal length and warmth' },
}

const ALIASES = new Map()
for (const [key, value] of Object.entries(EMOTIONS)) {
  ALIASES.set(key.toLowerCase(), key)
  ALIASES.set(value.zh, key)
}
ALIASES.set('happy', 'joy')
ALIASES.set('glad', 'joy')
ALIASES.set('sad', 'sadness')
ALIASES.set('angry', 'anger')
ALIASES.set('mad', 'anger')
ALIASES.set('annoyed', 'irritation')
ALIASES.set('anxious', 'anxiety')
ALIASES.set('worried', 'worry')
ALIASES.set('scared', 'fear')
ALIASES.set('ashamed', 'shame')
ALIASES.set('embarrassed', 'embarrassment')
ALIASES.set('bored', 'boredom')
ALIASES.set('lonely', 'loneliness')
ALIASES.set('jealous', 'jealousy')
ALIASES.set('grateful', 'gratitude')
ALIASES.set('affection', 'tenderness')
ALIASES.set('fond', 'tenderness')
ALIASES.set('开心', 'joy')
ALIASES.set('高兴', 'joy')
ALIASES.set('难过', 'sadness')
ALIASES.set('伤心', 'sadness')
ALIASES.set('生气', 'anger')
ALIASES.set('愤怒', 'anger')
ALIASES.set('烦', 'irritation')
ALIASES.set('焦虑', 'anxiety')
ALIASES.set('害怕', 'fear')
ALIASES.set('委屈', 'hurt')
ALIASES.set('失望', 'disappointment')
ALIASES.set('无聊', 'boredom')
ALIASES.set('孤独', 'loneliness')
ALIASES.set('吃醋', 'jealousy')
ALIASES.set('平静', 'calm')

/** Pull "emotion (4/5): reason" out of a free-text mood note. */
export function parseMood(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  const lowered = raw.toLowerCase()
  let key = null
  for (const [alias, target] of ALIASES) {
    if (lowered.startsWith(alias) || lowered.includes(alias)) { key = target; break }
  }
  if (!key) return { key: null, emotion: null, intensity: 3, text: raw }
  const match = /(?:^|\D)([1-5])\s*(?:\/\s*5|out of 5)?/.exec(raw)
  const intensity = match ? Number(match[1]) : 3
  return {
    key,
    emotion: EMOTIONS[key],
    intensity: Math.min(5, Math.max(1, intensity)),
    text: raw,
  }
}

/** Human-readable behavioural guidance for the current mood line. */
export function moodGuidance(moodText, ageHours) {
  const parsed = parseMood(moodText)
  if (!parsed?.emotion) {
    if (!moodText) return null
    return { line: moodText, cue: 'let it colour your tone, do not announce it', intensity: 3 }
  }
  const { emotion, intensity, text } = parsed
  const strength = intensity >= 4 ? 'strongly' : intensity <= 2 ? 'faintly' : 'noticeably'
  return {
    emotion: emotion.zh,
    key: parsed.key,
    intensity,
    line: `${text}`,
    cue: `It colours you ${strength}: ${emotion.cue}. Do not name the emotion or explain it.`,
  }
}

/**
 * A feeling does not last forever: past its fade window it is simply gone.
 * Returns the conversation fields to write back.
 */
export function fadeMood(moodText, moodAt, now = Date.now()) {
  const text = String(moodText || '').trim()
  if (!text) return { mood: '', moodAt: 0, faded: false }
  const hours = Number(moodFadeHours(text)) || 8
  const ageHours = (Number(now) - Number(moodAt || 0) * 1000) / 3_600_000
  if (ageHours >= hours) return { mood: '', moodAt: 0, faded: true }
  return { mood: text, moodAt: Number(moodAt) || 0, faded: false }
}

/** How long this feeling is supposed to last before it fully fades. */
export function moodFadeHours(moodText) {
  const parsed = parseMood(moodText)
  return parsed?.emotion?.fadeHours || 8
}
