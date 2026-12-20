import assert from 'node:assert/strict'
import test from 'node:test'

const sessions = await import('../lib/sessions.js')
const { personOfWorkspace, tidyWorkspaces, liveSessions } = sessions

test('only person workspaces belong to a person', () => {
  assert.equal(personOfWorkspace('/x/.dsh/ouk/people/p-abc/workspace'), 'p-abc')
  assert.equal(personOfWorkspace('\\x\\ouk\\people\\p-1\\workspace\\'), 'p-1')
  assert.equal(personOfWorkspace('/x/.dsh/ouk/prompts'), null)
  assert.equal(personOfWorkspace(''), null)
})

function fakeContext(workspaces) {
  const archived = []
  const registry = {
    archivedSessionIds: [],
    list: () => workspaces,
    archiveSession: async (id) => { archived.push(id) },
  }
  return { ctx: { get: (name) => (name === 'workspaceRegistry' ? registry : null) }, archived }
}

test('one live session survives per person, the rest are archived', async () => {
  const keep = 's-new'
  const { ctx, archived } = fakeContext([
    { path: '/r/people/p1/workspace', sessionIds: ['s-old', keep, 's-older'] },
    { path: '/r/people/p2/workspace', sessionIds: ['s-2a', 's-2b'] },
    { path: '/somewhere/else', sessionIds: ['x'] },
  ])
  const audits = []
  const core = { audit: (event) => audits.push(event) }
  const result = await tidyWorkspaces(ctx, core, { keepByPerson: { p1: keep } })
  assert.equal(result.archived, 3)
  assert.deepEqual(archived.sort(), ['s-2b', 's-old', 's-older'])
  assert.ok(audits.includes('sessions.tidied'))
})

test('the newest session is kept when the conversation has no binding', async () => {
  const { ctx, archived } = fakeContext([
    { path: '/r/people/p1/workspace', sessionIds: ['s-newest', 's-old'] },
  ])
  await tidyWorkspaces(ctx, { audit() {} })
  assert.deepEqual(archived, ['s-old'])
})

test('already archived sessions are left alone', async () => {
  const registryCalls = []
  const ctx = {
    get: () => ({
      archivedSessionIds: ['s-old'],
      list: () => [{ path: '/r/people/p1/workspace', sessionIds: ['s-new', 's-old'] }],
      archiveSession: async (id) => { registryCalls.push(id) },
    }),
  }
  await tidyWorkspaces(ctx, { audit() {} })
  assert.deepEqual(registryCalls, [])
})

test('liveSessions maps a person to the session their conversation used', () => {
  const core = { state: { conversations: {
    'a:1': { personId: 'p1', agentSessionId: 's1' },
    'a:2': { personId: 'p1', agentSessionId: 's2' },
    'a:3': { personId: 'p2' },
  } } }
  const map = liveSessions(core)
  assert.equal(map.p1, 's2')
  assert.equal(map.p2, undefined)
})

test('a person workspace is named OC · 名字(适配器 · 会话ID)', () => {
  const { personWorkspaceTitle } = sessions
  const core = {
    adapterLabel: (id) => (id === 'delta-chat' ? 'Delta Chat' : id),
    state: { conversations: {
      'delta-chat:12': { personId: 'p1', adapterId: 'delta-chat', chatId: '12', agentSessionId: 's-live', lastIncomingAt: 5 },
      'delta-chat:14': { personId: 'p1', adapterId: 'delta-chat', chatId: '14', lastIncomingAt: 9 },
    } },
  }
  assert.equal(personWorkspaceTitle(core, { id: 'p1', name: 'osmuikosmh' }), 'OC · osmuikosmh(Delta Chat · 14)')
})

test('workspace title follows the newest adapter and can refresh live', async () => {
  const { personWorkspaceTitle, refreshWorkspaceTitle } = sessions
  const workspace = {
    path: '/r/people/p1/workspace',
    title: 'old',
    async setTitle(title) { this.title = title },
  }
  const registry = { list: () => [workspace] }
  const ctx = { get: (name) => (name === 'workspaceRegistry' ? registry : null) }
  const core = {
    adapterLabel: (id) => (id === 'delta-chat' ? 'Delta Chat' : id === 'dsh-im' ? 'QQ' : id),
    person: (id) => ({ id, name: 'osmuikosmh' }),
    state: { conversations: {
      'delta-chat:14': { personId: 'p1', adapterId: 'delta-chat', chatId: '14', lastIncomingAt: 5 },
      'dsh-im:qq:1|user:1': { personId: 'p1', adapterId: 'dsh-im', chatId: '14', lastIncomingAt: 9 },
    } },
    audit() {},
  }
  assert.equal(personWorkspaceTitle(core, { id: 'p1', name: 'osmuikosmh' }), 'OC · osmuikosmh(QQ · 14)')
  assert.equal(await refreshWorkspaceTitle(ctx, core, 'p1'), true)
  assert.equal(workspace.title, 'OC · osmuikosmh(QQ · 14)')
})

test('without a conversation the title still names the person', () => {
  const { personWorkspaceTitle } = sessions
  const core = { adapterLabel: (id) => id, state: { conversations: {} } }
  assert.equal(personWorkspaceTitle(core, { id: 'p2', name: 'sb' }), 'OC · sb')
})

test('title refresh follows the newest friend message', async () => {
  const { renameSessionTitle } = sessions
  const renamed = []
  const core = { audit() {} }
  const ctx = {
    get: (name) => (name === 'sessions'
      ? { get: (id) => ({ id }) }
      : name === 'sessionTitle'
        ? { get: () => ({ title: '[对话] 旧的' }), rename: (_session, title) => renamed.push(title) }
        : null),
  }
  const history = [
    { role: 'friend', text: '别回' },
    { role: 'me', text: '在吗' },
    { role: 'friend', text: '今天天气怎么样，帮我看下外面是不是下雨了' },
  ]
  assert.equal(renameSessionTitle(ctx, core, 's-1', { kind: 'friend', chat: { history } }), true)
  assert.equal(renamed[0], '[对话] 今天天气怎么样，帮我看下外面是不是下雨了')
})

test('group session title uses the group name instead of the last message', () => {
  const { renameSessionTitle } = sessions
  const renamed = []
  const core = { audit() {} }
  const ctx = {
    get: (name) => (name === 'sessions'
      ? { get: (id) => ({ id }) }
      : name === 'sessionTitle'
        ? { get: () => ({ title: '[群聊] @D9F1' }), rename: (_session, title) => renamed.push(title) }
        : null),
  }
  assert.equal(renameSessionTitle(ctx, core, 's-g1', {
    kind: 'group',
    chat: { name: '周末群', history: [{ role: 'friend', text: '@D9F1' }] },
  }), true)
  assert.equal(renamed[0], '[群聊] 周末群')
})

test('tidy refreshes existing group session titles from the group name', async () => {
  const renamed = []
  const registry = {
    archivedSessionIds: [],
    list: () => [{ path: '/r/people/g1/workspace', sessionIds: ['s-g1'] }],
    archiveSession: async () => {},
  }
  const ctx = {
    get: (name) => {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessions') return { get: (id) => ({ id }) }
      if (name === 'sessionTitle') {
        return {
          get: () => ({ title: '[群聊] @D9F1' }),
          rename: (_session, title) => renamed.push(title),
        }
      }
      return null
    },
  }
  const core = {
    audit() {},
    person: (id) => id === 'g1' ? { id, kind: 'group', name: '周末群' } : null,
    state: {
      conversations: {
        k: { personId: 'g1', isGroup: true, agentSessionId: 's-g1', name: 'group:g1', history: [] },
      },
    },
  }
  await tidyWorkspaces(ctx, core, { keepByPerson: { g1: 's-g1' }, rename: false })
  assert.deepEqual(renamed, ['[群聊] 周末群'])
})

test('ungrouped sessions are exactly the ones no workspace owns', async () => {
  const { archiveUngrouped } = sessions
  const archived = []
  const ctx = {
    get: (name) => (name === 'sessions'
      ? { list: () => ['s-owned', 's-loose', 's-gone', 's-live'] }
      : name === 'workspaceRegistry'
        ? {
          list: () => [{ path: '/w', sessionIds: ['s-owned'] }],
          archivedSessionIds: ['s-gone'],
          archiveSession: async (id) => { archived.push(id) },
        }
        : null),
  }
  const result = await archiveUngrouped(ctx, { root: '/nonexistent-ouk/.dsh/ouk', audit() {} }, { keep: ['s-live'] })
  assert.deepEqual(archived, ['s-loose'])
  assert.deepEqual(result.candidates, ['s-loose'])
})
