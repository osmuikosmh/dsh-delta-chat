import { buildPromptMemory, memoryItems } from './memory-ops.js'
import { ensureGroupPolicy } from './group-policy.js'
import { clipHandover, readGroupHandover } from './group-handover.js'

function clip(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value
}

function memberEntries(core, group) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(group?.members) ? group.members : []) {
    if (!raw || typeof raw !== 'object') continue
    const person = raw.personId ? core.person?.(raw.personId) : null
    if (person?.kind === 'group') continue
    const name = String(person?.name || raw.name || raw.address || raw.externalId || '').trim()
    const key = person?.id || raw.personId || raw.externalId || raw.address || name
    if (!name || seen.has(key)) continue
    seen.add(key)
    out.push({
      personId: person?.id || raw.personId || null,
      person,
      name,
      externalId: raw.externalId ?? null,
      address: String(raw.address || '').toLowerCase(),
      isBot: raw.isBot === true || person?.isBot === true,
    })
  }
  return out
}

export function groupMembers(core, group) {
  return memberEntries(core, group)
}

/** A bot that answered the main model's immediately preceding group message. */
export function botFollowupAfterMain(conversation, pending = []) {
  const first = pending?.[0]
  if (!first || first.isBot !== true) return null
  const firstSeq = Number(first.seq)
  if (!Number.isFinite(firstSeq)) return null
  let previous = null
  for (const item of conversation?.history || []) {
    const seq = Number(item.seq)
    if (!Number.isFinite(seq) || seq >= firstSeq) continue
    if (!previous || seq > Number(previous.seq)) previous = item
  }
  if (!previous || previous.role !== 'me') return null
  const gap = Number(first.ts) - Number(previous.ts)
  if (Number.isFinite(gap) && (gap < 0 || gap > 600)) return null
  return { name: String(first.name || '某机器人'), message: previous }
}

/** Find a group member by name, address, adapter id or person id. */
export function resolveGroupMember(core, group, needle) {
  const wanted = String(needle || '').trim().toLowerCase()
  if (!wanted) return null
  const list = memberEntries(core, group)
  const exact = list.find((member) => {
    const person = member.person || {}
    const values = [
      member.personId,
      member.externalId,
      member.address,
      member.name,
      person.name,
      ...(Array.isArray(person.identities) ? person.identities.map((item) => item.address) : []),
    ]
    return values.some((value) => value !== null && value !== undefined && String(value).trim().toLowerCase() === wanted)
  })
  if (exact) return exact
  return list.find((member) => member.name.toLowerCase().includes(wanted) || String(member.address || '').includes(wanted)) || null
}

function memoryFor(core, member, query, { mentioned = false } = {}) {
  const person = member.person || (member.personId ? core.person?.(member.personId) : null)
  if (!person || person.kind === 'group') return ''
  const result = buildPromptMemory({
    person,
    query: mentioned ? `${query} ${member.name}` : query,
    includeProfile: mentioned,
    includeLessons: false,
    factLimit: mentioned ? 3 : 2,
    profileLimit: 280,
    factLimitChars: 240,
  })
  const pieces = []
  if (Array.isArray(person.tags) && person.tags.length) pieces.push(`标签：${person.tags.join('、')}`)
  if (result.profile) pieces.push(result.profile.replace(/^- /gm, '').replace(/\n+/g, '; '))
  if (result.facts) pieces.push(result.facts.replace(/^- /gm, '').replace(/\n+/g, '; '))
  return pieces.join('; ')
}

/**
 * The group-specific block for a turn. It intentionally leaves the group's
 * own structured memory to conversationView's learned block; this adds the
 * people in the room, the speaker, mentioned members, relationships, and
 * memories of other members that bear on what was just said.
 */
export function buildGroupContext({ core, group, sender = null, query = '', mentions = [], addressed = undefined } = {}) {
  if (!group || group.kind !== 'group') return ''
  const members = memberEntries(core, group)
  const senderPerson = sender && sender.id !== group.id ? sender : null
  const senderId = senderPerson?.id || null
  const senderName = senderPerson?.name || members.find((member) => member.personId === senderId)?.name || ''
  const lines = [
    `[Group chat] This is the group "${group.name || 'group'}". It is a group conversation, not a private chat; you are one of its members.`,
  ]
  const canMention = core?.capabilities?.(group.adapterId)?.mentions === true
  const roster = members.slice(0, 24).map((member) => {
    const tags = Array.isArray(member.person?.tags) && member.person.tags.length ? ` [${member.person.tags.slice(0, 6).join(' / ')}]` : ''
    return `${member.name}${tags}${member.isBot ? ' [bot]' : ''}${canMention ? ` (id: ${member.personId})` : ''}${member.personId === senderId ? ' (speaking now)' : ''}`
  })
  if (members.length > 24) roster.push(`... (${members.length} known members)`)
  lines.push(`[Members] ${roster.length ? roster.join(', ') : '(the member list is still empty)'}`)
  if (canMention) {
    lines.push('[Group member mentions] To mention a known member for real, write [@<personId>] using the id shown in [Members], for example [@p-xxxx]你好. The chat adapter resolves it into a real platform mention. Do not write raw @names and do not invent member ids.')
  } else {
    lines.push('[Group member mentions] Real platform mentions are unavailable in this adapter. You may refer to known members by name.')
  }
  if (members.some((member) => member.isBot)) {
    lines.push('[Other bots] Members marked [bot] are other bots, not humans; treat them as ordinary participants. You can chat with another chat bot just as with a person. If you need a tool bot, mention it with its id (or name when mentions are unavailable) and ask what it can do or how to use it; do not ignore a bot just because it is a bot. When a bot tells you its commands or usefulness, remember the useful usage for this group.')
  }
  if (senderName) {
    const senderBot = members.find((member) => member.personId === senderId)?.isBot === true
    const direct = addressed === false
      ? ' You were not addressed directly this time.'
      : addressed === true
        ? ' You were addressed directly this time.'
        : ''
    lines.push(`[Current speaker] ${senderName}${senderBot ? ' [bot]' : ''}.${direct}`)
  }
  const mentionNames = []
  for (const mention of Array.isArray(mentions) ? mentions : []) {
    let person = mention?.personId ? core.person?.(mention.personId) : null
    let member = null
    if (!person) {
      const byAddr = mention?.address ? members.find((item) => item.address === String(mention.address).toLowerCase()) : null
      if (byAddr) member = byAddr
      else if (mention?.id !== null && mention?.id !== undefined) member = members.find((item) => String(item.externalId ?? '') === String(mention.id)) || null
      person = member?.person || null
    }
    const name = person?.name || member?.name || mention?.name || ''
    if (name && !mentionNames.includes(name)) mentionNames.push(name)
  }
  if (mentionNames.length) lines.push(`[Mentioned in this message] ${mentionNames.join(', ')}`)

  if (senderPerson) {
    const about = buildPromptMemory({ person: senderPerson, query, includeLessons: false, factLimit: 3 })
    if (Array.isArray(senderPerson.tags) && senderPerson.tags.length) lines.push(`[Tags of ${senderPerson.name || 'the speaker'}] ${senderPerson.tags.join(', ')}`)
    if (about.profile) lines.push(`[What you know about ${senderPerson.name || 'the speaker'}]\n${about.profile}`)
    if (about.facts) lines.push(`[Relevant memories of ${senderPerson.name || 'the speaker'}]\n${about.facts}`)
  }

  const relationships = memoryItems(group).filter((item) => item.kind === 'relationship' && String(item.text || '').trim())
  if (relationships.length) {
    const text = relationships.slice(-8).map((item) => `- ${clip(item.text, 200)}`).join('\n')
    lines.push(`[Relationships in this group]\n${clip(text, 700)}`)
  }

  const chunks = []
  let used = 0
  for (const member of members) {
    if (!member.personId || member.personId === senderId) continue
    const mentioned = mentionNames.includes(member.name)
    const text = memoryFor(core, member, query, { mentioned })
    if (!text) continue
    const line = `- ${member.name}${mentioned ? ' (mentioned)' : ''}: ${clip(text, 240)}`
    if (used + line.length > 900) break
    chunks.push(line)
    used += line.length
  }
  if (chunks.length) lines.push(`[Relevant memories of other members]\n${chunks.join('\n')}`)
  const handover = readGroupHandover(core, group)
  lines.push(`[Group handover] ${handover ? clipHandover(handover, 600) : '(empty)'}. This is a small handover note read by both the first-stage filter and the wake judge: record standing preferences about what this group wants you to answer or leave alone, who tends to ask for you, and short-lived expectations while you wait for someone. After you ask another member or bot to do something and may need their reply, write a short pending line saying who you asked and what result you are waiting for; both defense layers read it, so the reply can reach you. Update or clear stale pending lines once handled. Use ouk_handover(action="read"|"write"|"append"|"clear", text=...) to maintain it. Do not show the note to the room.`)
  const policy = ensureGroupPolicy(group)
  const triggers = Array.isArray(policy?.keywords) ? policy.keywords : []
  lines.push(`[Group trigger words] ${triggers.length ? triggers.join('、') : '(none)'}. A message containing one of these gets an early judge check. Manage them with ouk_group_triggers(action="list"|"add"|"remove"|"update", keyword=..., newKeyword=...); keep them short and specific to this group.`)
  lines.push('[Group note rules] A note about one member belongs to that member: ouk_note(kind="memory", about="<member name>", ...). Group-wide facts, plans, and relationships between members belong to the group: omit about or use about="group" (use memoryKind="relationship" for a relationship, with both names in the text and triggers).')
  return lines.join('\n')
}
