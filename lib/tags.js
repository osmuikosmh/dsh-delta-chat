export const MAX_PERSON_TAGS = 20
export const MAX_TAG_CHARS = 16

const TAG_PUNCTUATION = /[\p{P}\p{S}]/u

export function validatePersonTags(input) {
  if (!Array.isArray(input)) return { ok: false, error: '标签必须是数组' }
  const tags = []
  const seen = new Set()
  for (const raw of input) {
    const tag = String(raw ?? '').trim()
    if (!tag) continue
    if ([...tag].length > MAX_TAG_CHARS) return { ok: false, error: `每个标签不能超过 ${MAX_TAG_CHARS} 个字` }
    if (TAG_PUNCTUATION.test(tag)) return { ok: false, error: `标签不能包含标点符号：${tag}` }
    if (seen.has(tag)) continue
    tags.push(tag)
    seen.add(tag)
  }
  if (tags.length > MAX_PERSON_TAGS) return { ok: false, error: `每个用户最多 ${MAX_PERSON_TAGS} 个标签` }
  return { ok: true, tags }
}
