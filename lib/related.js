import { groupMembers } from './group.js'

const MAX_DETAILED_GROUPS = 6
const MAX_GROUP_MEMBERS = 10
const MAX_PRIVATE_MEMBERS = 8

function clip(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value
}

function recentLines(conversation, limit = 3, width = 160) {
  const history = Array.isArray(conversation?.history) ? conversation.history.slice(-limit) : []
  return history
    .map((entry) => {
      const who = entry.role === 'me' ? 'you' : String(entry.name || 'someone')
      const text = clip(entry.text, width)
      return text ? `${who}: ${text}` : ''
    })
    .filter(Boolean)
    .join(' | ')
}

function activityOf(conversation) {
  const last = conversation?.history?.at(-1)?.ts || 0
  return Math.max(
    Number(conversation?.lastIncomingAt) || 0,
    Number(conversation?.lastReplyAt) || 0,
    Number(last) || 0,
  )
}

function latestConversation(conversations) {
  return conversations.sort((a, b) => activityOf(b) - activityOf(a))[0] || null
}

export function groupConversation(core, group) {
  return latestConversation(
    Object.values(core.state.conversations || {}).filter((conversation) => conversation.isGroup && conversation.personId === group.id),
  )
}

export function privateConversation(core, personId) {
  return latestConversation(
    Object.values(core.state.conversations || {}).filter((conversation) => !conversation.isGroup && conversation.personId === personId),
  )
}

/** Every group entity the person is a member of. */
export function groupsForPerson(core, person) {
  const id = typeof person === 'string' ? person : person?.id
  if (!id) return []
  const personRecord = typeof person === 'string' ? core.person?.(person) : person
  const addresses = new Set()
  const address = String(personRecord?.address || '').trim().toLowerCase()
  if (address) addresses.add(address)
  for (const identity of Array.isArray(personRecord?.identities) ? personRecord.identities : []) {
    const value = String(identity?.address || '').trim().toLowerCase()
    if (value) addresses.add(value)
  }
  return Object.values(core.state.people || {}).filter((candidate) => {
    if (candidate?.kind !== 'group' || !Array.isArray(candidate.members)) return false
    return candidate.members.some((member) => (
      member?.personId === id || (member?.address && addresses.has(String(member.address).trim().toLowerCase()))
    ))
  })
}

/** Group AI targets available to a person's private chat. */
export function handoffTargetsForPrivate(core, person) {
  const targets = []
  const seen = new Set()
  for (const group of groupsForPerson(core, person).sort((a, b) => activityOf(groupConversation(core, b)) - activityOf(groupConversation(core, a)))) {
    const conversation = groupConversation(core, group)
    if (!conversation || seen.has(conversation.key)) continue
    seen.add(conversation.key)
    targets.push({ kind: 'group', handle: group.id, label: group.name || group.id, conversation, group })
  }
  return targets
}

/** Private AI targets available to a group chat. */
export function handoffTargetsForGroup(core, group) {
  if (!group || group.kind !== 'group') return []
  const targets = []
  const seen = new Set()
  for (const member of groupMembers(core, group)) {
    if (!member.personId || member.isBot) continue
    const conversation = privateConversation(core, member.personId)
    if (!conversation || seen.has(conversation.key)) continue
    seen.add(conversation.key)
    targets.push({ kind: 'member', handle: member.personId, label: member.name, conversation, person: member.person || null })
  }
  return targets
}

/** All AIs the current conversation may hand off to. */
export function handoffTargets(core, conversation) {
  if (!conversation) return []
  const sourceKey = conversation.key || ''
  const targets = conversation.isGroup
    ? handoffTargetsForGroup(core, core.person?.(conversation.personId))
    : handoffTargetsForPrivate(core, core.person?.(conversation.personId))
  return targets.filter((target) => target.conversation.key !== sourceKey)
}

function handoffHint(targets) {
  if (!targets.length) return ''
  const list = targets.slice(0, 20).map((target) => `${target.label} (to="${target.handle}")`).join('; ')
  return `[AI handoff] You can hand a short task or message to the AI in another related conversation with ouk_handoff(to="<handle>", message="..."). Targets: ${list}. This reaches the other AI only, not the people in this chat; keep private chat content out of group chats.`
}

/** The private-chat view sees all group chats this person belongs to. */
export function buildPrivateGroupContext({ core, person } = {}) {
  const groups = groupsForPerson(core, person)
    .map((group) => ({ group, conversation: groupConversation(core, group) }))
    .sort((a, b) => activityOf(b.conversation) - activityOf(a.conversation))
  if (!groups.length) return ''
  const lines = ['[Groups this person is in] You can look at these group chats the person belongs to and use them as background in this private chat; keep unrelated group content out of your reply.']
  let detailed = 0
  for (const { group, conversation } of groups) {
    const members = groupMembers(core, group).map((member) => `${member.name}${member.isBot ? ' [bot]' : ''}`)
    const roster = members.slice(0, MAX_GROUP_MEMBERS).join(', ')
    const header = `- ${group.name || 'group'}${roster ? ` (members: ${roster}${members.length > MAX_GROUP_MEMBERS ? ', ...' : ''})` : ''}`
    const recent = recentLines(conversation, 3, 160)
    const memory = clip(group.memory, 240)
    if (detailed < MAX_DETAILED_GROUPS && (recent || memory)) {
      lines.push(header)
      if (recent) lines.push(`  Recent group messages: ${recent}`)
      if (memory) lines.push(`  Group memory: ${memory}`)
      detailed += 1
    } else {
      lines.push(header)
    }
  }
  const hint = handoffHint(handoffTargetsForPrivate(core, person))
  if (hint) lines.push(hint)
  return lines.join('\n')
}

/** A group-chat view sees the private context of members it already knows. */
export function buildGroupRelatedContext({ core, group } = {}) {
  if (!group || group.kind !== 'group') return ''
  const members = groupMembers(core, group)
  const lines = ['[Known members\' private context] You can use what you know from private chats with these members as background, but never quote or reveal their private chat content in the group.']
  let included = 0
  for (const member of members) {
    if (!member.personId || member.isBot) continue
    const conversation = privateConversation(core, member.personId)
    if (!conversation) continue
    const recent = recentLines(conversation, 3, 160)
    const memory = clip(member.person?.memory, 200)
    if (!recent && !memory) continue
    lines.push(`- ${member.name}: ${recent || '(no recent private messages)'}${memory ? ` | memory: ${memory}` : ''}`)
    included += 1
    if (included >= MAX_PRIVATE_MEMBERS) break
  }
  const hint = handoffHint(handoffTargetsForGroup(core, group))
  if (hint) lines.push(hint)
  return lines.length > 1 ? lines.join('\n') : ''
}
