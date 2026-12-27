import assert from 'node:assert/strict'
import test from 'node:test'

const {
  registerTui,
  tuiCategories,
  tuiCoreMenuItems,
  tuiItems,
  tuiMemoryItems,
  tuiPeopleItems,
  tuiPromptItems,
  tuiScheduleItems,
  tuiTrashItems,
  TUI_COMMAND,
  TUI_SCENE_ID,
} = await import('../lib/tui.js')

test('tui top-level tabs match the Web settings tabs', () => {
  assert.deepEqual(tuiCategories().map((item) => [item.id, item.label]), [
    ['core', '核心'],
    ['people', '用户'],
    ['prompts', '提示词'],
    ['memory', '记忆'],
    ['time', '时间'],
    ['adapters', '适配器'],
    ['trash', '回收站'],
  ])
})

test('core menu exposes the kernel switch and each settings category', () => {
  const items = tuiCoreMenuItems({ enabled: true })
  assert.deepEqual(items.map((item) => [item.kind, item.id]), [
    ['kernel', 'kernel'],
    ['menu', 'basic'],
    ['menu', 'memory'],
    ['menu', 'evolve'],
    ['menu', 'agent'],
    ['menu', 'retry'],
    ['menu', 'model'],
  ])
  assert.equal(items[0].value, true)
})

test('tui setting items mirror core settings without internal keys', () => {
  const values = {
    displayName: '测试',
    replyDebounceMs: 1200,
    chatProvider: 'deepseek',
    chatModel: 'chat',
    friendPermissions: 'read-only',
    ownerPermissions: 'auto',
  }
  const core = {
    setting: (key) => values[key],
    permissionOptions: () => [
      { value: 'read-only', label: '仅可查看', descriptions: { zh: '仅可查看' } },
      { value: 'workspace-write', label: '工作区内修改', descriptions: { zh: '工作区内修改' } },
      { value: 'danger-full-access', label: '完全权限', descriptions: { zh: '完全权限' } },
      { value: 'auto', label: '自动审查', badge: 'EXP', descriptions: { zh: '自动审查 EXP' } },
    ],
  }
  const basic = tuiItems(core, 'basic')
  assert.ok(basic.some((item) => item.key === 'displayName' && item.value === '测试'))
  assert.ok(basic.some((item) => item.key === 'replyDebounceMs' && item.value === 1200))
  assert.equal(basic.some((item) => item.key === 'enabled'), false)
  const agentItems = tuiItems(core, 'agent')
  const permissions = agentItems.find((item) => item.key === 'friendPermissions')
  assert.equal(permissions.kind, 'select')
  assert.ok(permissions.options.some((option) => option.value === 'workspace-write'))
  const owner = agentItems.find((item) => item.key === 'ownerPermissions')
  assert.equal(owner.kind, 'select')
  assert.equal(owner.value, 'auto')
  assert.ok(owner.options.some((option) => option.value === 'auto' && option.descriptions.zh === '自动审查 EXP'))
  const choices = {
    catalog: {
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{ id: 'chat', name: 'Chat', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }],
      }],
    },
    presets: [{ id: 'chat', name: 'Chat' }],
  }
  const model = tuiItems(core, 'model', choices)
  const chatModel = model.find((item) => item.key === 'chatModel')
  assert.equal(chatModel.kind, 'select')
  assert.equal(chatModel.value, 'deepseek::chat')
  assert.ok(chatModel.options.some((option) => option.value === 'deepseek::chat'))
  assert.equal(model.some((item) => item.key === 'chatProvider'), false)
  assert.equal(model.some((item) => item.key === 'avatarHash'), false)
  assert.equal(tuiItems(core, 'adapters').length, 0)
})

test('tui overview items mirror people, prompts, memory, schedules and trash', () => {
  const now = Date.now()
  const state = {
    people: {
      owner: {
        id: 'owner',
        name: '主人甲',
        isOwner: true,
        identities: [{ address: 'a@example' }],
        memories: { items: [{ text: '喜欢猫' }] },
        longMemory: 'abc',
      },
      friend: {
        id: 'friend',
        name: '朋友乙',
        identities: [{ address: 'b@example' }],
        memories: { items: [] },
      },
      group: {
        id: 'group',
        name: '群聊丙',
        kind: 'group',
        members: [{}, {}],
        memories: { items: [] },
      },
    },
    conversations: {
      c1: { personId: 'owner', history: [{}, {}] },
      c2: { personId: 'group', history: [{}] },
    },
    knowledge: { items: [{ text: '全局知识' }] },
    schedules: [
      { id: 's1', at: now + 60_000, text: '喝水', conversationKey: 'c1', chatId: 'chat-1' },
    ],
    trash: [
      { id: 't1', kind: 'person', label: '旧用户', deletedAt: now, payload: {} },
    ],
  }
  const core = { state, setting: (key) => (key === 'trashRetentionDays' ? 7 : undefined) }
  const people = tuiPeopleItems(core)
  assert.equal(people[0].id, 'owner')
  assert.equal(people[0].isOwner, true)
  assert.equal(people[0].memoryCount, 1)
  assert.equal(people[0].historyCount, 2)
  assert.equal(people[0].addresses[0], 'a@example')
  const group = people.find((item) => item.id === 'group')
  assert.equal(group.kind, 'group')
  assert.equal(group.members, 2)
  assert.equal(group.historyCount, 1)

  const memory = tuiMemoryItems(core)
  assert.equal(memory[0].id, 'global')
  assert.equal(memory[0].memoryCount, 1)
  assert.ok(memory.some((item) => item.id === 'owner' && item.longMemoryChars === 3))

  const prompts = tuiPromptItems({ persona: '人设内容', limits: '' })
  assert.deepEqual(prompts.map((item) => item.id), ['persona', 'limits'])
  assert.equal(prompts[0].value, '人设内容')

  const schedules = tuiScheduleItems(core)
  assert.equal(schedules.length, 1)
  assert.equal(schedules[0].name, 'chat-1')
  assert.equal(schedules[0].text, '喝水')

  const trash = tuiTrashItems(core)
  assert.equal(trash.length, 1)
  assert.equal(trash[0].trashKind, 'person')
  assert.equal(trash[0].label, '旧用户')
  assert.equal(typeof trash[0].daysLeft, 'number')
})

test('tui adapter items include live adapters and registered factories', () => {
  const adapter = {
    id: 'delta-chat',
    state: 'running',
    adapter: {},
  }
  const core = {
    adapters: new Map([['delta-chat', adapter]]),
    adapterFactories: new Map([['delta-chat', () => {}], ['dsh-im', () => {}]]),
    isAdapterEnabled: (id) => id === 'delta-chat',
  }
  const items = tuiItems(core, 'adapters')
  assert.equal(items.length, 2)
  assert.deepEqual(items.map((item) => [item.id, item.enabled, item.state]), [
    ['delta-chat', true, 'running'],
    ['dsh-im', false, 'registered'],
  ])
})

test('registerTui registers a scene and opens it from /ouk', () => {
  let scene
  let command
  let disposed
  let open = false
  const tuiCtx = {
    tuiScenes: {
      register(descriptor) {
        scene = descriptor
        return () => { disposed = 'scene' }
      },
      open(id) { return open && id === TUI_SCENE_ID },
    },
    commands: {
      register(definition) {
        command = definition
        return () => { disposed = 'command' }
      },
    },
    effect(fn) { this.dispose = fn() },
  }
  assert.equal(registerTui(tuiCtx, {}), true)
  assert.equal(scene.id, TUI_SCENE_ID)
  assert.equal(typeof scene.component, 'function')
  assert.equal(command.name, TUI_COMMAND)
  assert.equal(command.handler().kind, 'error')
  open = true
  assert.equal(command.handler().kind, 'success')
  tuiCtx.dispose()
  assert.ok(disposed)
})

test('the TUI plugin is a bundle row that waits for TUI services', async () => {
  const plugin = await import('../packages/tui/index.js')
  assert.equal(plugin.name, 'dsh-ouk-tui')
  assert.deepEqual(plugin.inject, ['oukCore', 'tuiScenes', 'commands', 'tuiDialogs'])
})

function makeHarness(core, dialogsService) {
  let scene
  let command
  const tuiCtx = {
    tuiScenes: { register(descriptor) { scene = descriptor; return () => {} }, open() { return true } },
    commands: { register(definition) { command = definition; return () => {} } },
    tuiDialogs: dialogsService,
    effect() {},
  }
  registerTui(tuiCtx, core)
  assert.equal(command.name, 'ouk')
  let input
  let hook = 0
  const states = []
  const effects = []
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = hook++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value }]
    },
    useEffect(fn) { effects.push(fn) },
  }
  const ui = {
    Box: 'Box',
    Text: 'Text',
    useTerminalSize: () => ({ columns: 100, rows: 30 }),
    useInput(handler) { input = handler },
  }
  const render = () => {
    hook = 0
    input = undefined
    effects.length = 0
    const tree = scene.component({ React, ui, close() {} })
    for (const fn of effects) fn()
    const text = []
    const walk = (node) => {
      if (node == null) return
      if (typeof node === 'string' || typeof node === 'number') { text.push(String(node)); return }
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (node.children) node.children.forEach(walk)
    }
    walk(tree)
    return text.join('\n')
  }
  return {
    render,
    text() { return render() },
    press(char = '', key = {}) {
      render()
      assert.equal(typeof input, 'function')
      input(char, key)
    },
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

test('tui scene renders core menu and switches to Web-style tabs', async () => {
  const core = {
    enabled: true,
    adapters: new Map([['delta-chat', { state: 'running', error: '' }]]),
    adapterFactories: new Map([['delta-chat', () => {}], ['dsh-im', () => {}]]),
    isAdapterEnabled: (id) => id === 'delta-chat',
    setting: (key) => ({ displayName: '测试' }[key]),
    status: () => ({ people: 1, groups: 0, conversations: 2 }),
    onChange: () => () => {},
    readPrompt: async () => '',
  }
  const harness = makeHarness(core)
  let rendered = harness.text()
  assert.match(rendered, /Ouk core/)
  assert.match(rendered, /\[核心\]/)
  assert.match(rendered, /用户/)
  assert.match(rendered, /提示词/)
  assert.match(rendered, /基础/)
  await flush()
  for (let i = 0; i < 5; i++) {
    harness.press('', { tab: true })
  }
  rendered = harness.text()
  assert.match(rendered, /\[适配器\]/)
  assert.match(rendered, /delta-chat/)
  assert.match(rendered, /dsh-im/)
})

test('tui scene opens core categories and edits select fields without text input', async () => {
  const values = {
    displayName: '测试',
    friendPermissions: 'workspace-write',
    chatProvider: 'deepseek',
    chatModel: 'chat',
    chatEffort: 'low',
  }
  const saves = []
  const core = {
    enabled: true,
    adapters: new Map(),
    adapterFactories: new Map(),
    isAdapterEnabled: () => false,
    setting: (key) => values[key],
    saveSettings: async (patch) => {
      saves.push(patch)
      Object.assign(values, patch)
    },
    status: () => ({ people: 1, groups: 0, conversations: 1 }),
    onChange: () => () => {},
    readPrompt: async () => '',
    modelCatalog: async () => ({
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{ id: 'chat', name: 'Chat', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }],
      }, {
        id: 'openai',
        name: 'OpenAI',
        models: [{ id: 'gpt', name: 'GPT', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }],
      }],
    }),
    agentPresetChoices: async () => ({ available: true, options: [] }),
  }
  const harness = makeHarness(core)
  harness.text()
  await flush()
  harness.text()
  for (let i = 0; i < 4; i++) harness.press('', { downArrow: true })
  harness.press('', { return: true })
  harness.press('', { downArrow: true })
  harness.text()
  harness.press('', { return: true })
  await flush()
  harness.text()
  assert.ok(saves.some((patch) => patch.friendPermissions === 'danger-full-access'))
  assert.equal(harness.text().includes('▏'), false, 'a select must not enter text editing')
  harness.press('', { escape: true })
  for (let i = 0; i < 6; i++) harness.press('', { downArrow: true })
  harness.press('', { return: true })
  harness.text()
  harness.press('', { return: true })
  await flush()
  harness.text()
  assert.ok(saves.some((patch) => patch.chatProvider === 'openai' && patch.chatModel === 'gpt'))
})

test('tui scene edits prompts and shows trash entries', async () => {
  const now = Date.now()
  const prompts = { persona: '旧人设', limits: '旧限制' }
  const writes = []
  const state = {
    people: {},
    conversations: {},
    schedules: [],
    trash: [
      { id: 't1', kind: 'schedule', label: '旧日程', deletedAt: now, payload: { entry: {} } },
    ],
  }
  const core = {
    enabled: true,
    adapters: new Map(),
    adapterFactories: new Map(),
    isAdapterEnabled: () => false,
    setting: (key) => (key === 'trashRetentionDays' ? 7 : undefined),
    status: () => ({ people: 0, groups: 0, conversations: 0 }),
    onChange: () => () => {},
    state,
    readPrompt: async (name) => prompts[name] || '',
    writePrompt: async (name, text) => { writes.push([name, text]); prompts[name] = text; return '' },
    saveSettings: async () => {},
    audit: () => {},
    translator: { kick() {} },
    root: '/tmp/ouk-test',
  }
  const harness = makeHarness(core)
  harness.text()
  await flush()
  harness.text()
  for (let i = 0; i < 2; i++) harness.press('', { tab: true })
  let rendered = harness.text()
  assert.match(rendered, /\[提示词\]/)
  assert.match(rendered, /人格与说话方式/)
  harness.press('', { return: true })
  rendered = harness.text()
  assert.match(rendered, /编辑提示词 · 人格与说话方式/)
  harness.press('', { home: true })
  harness.press('新')
  harness.press('', { end: true })
  harness.press('', { return: true })
  harness.press('s', { ctrl: true })
  await flush()
  harness.text()
  assert.equal(writes.length, 1)
  assert.equal(writes[0][0], 'persona')
  assert.equal(writes[0][1], '新旧人设\n')

  for (let i = 0; i < 4; i++) harness.press('', { tab: true })
  rendered = harness.text()
  assert.match(rendered, /\[回收站\]/)
  assert.match(rendered, /旧日程/)
})

test('tui scene uses Tab/Shift+Tab for tabs and arrows for setting values', async () => {
  const values = { friendPermissions: 'workspace-write', displayName: '测试' }
  const saves = []
  const core = {
    enabled: true,
    adapters: new Map(),
    adapterFactories: new Map(),
    isAdapterEnabled: () => false,
    setting: (key) => values[key],
    saveSettings: async (patch) => { saves.push(patch); Object.assign(values, patch) },
    status: () => ({ people: 1, groups: 0, conversations: 1 }),
    onChange: () => () => {},
    readPrompt: async () => '',
  }
  const harness = makeHarness(core)
  harness.text()
  await flush()
  harness.text()
  for (let i = 0; i < 4; i++) harness.press('', { downArrow: true })
  harness.press('', { return: true })
  harness.press('', { downArrow: true })
  let rendered = harness.text()
  assert.match(rendered, /好友会话权限/)
  harness.press('', { rightArrow: true })
  await flush()
  rendered = harness.text()
  assert.match(rendered, /\[核心\]/)
  assert.ok(saves.some((patch) => patch.friendPermissions === 'danger-full-access'))

  harness.press('', { tab: true })
  rendered = harness.text()
  assert.match(rendered, /\[用户\]/)
  harness.press('', { tab: true, shift: true })
  rendered = harness.text()
  assert.match(rendered, /\[核心\]/)
})

test('tui scene uses m for the dialog menu and an input dialog for text settings', async () => {
  const values = { friendPermissions: 'workspace-write', displayName: '测试' }
  const saves = []
  let selectRequest
  let inputRequest
  const dialogs = {
    select: async (request) => { selectRequest = request; return 'option-0' },
    input: async (request) => { inputRequest = request; return '新名字' },
  }
  const core = {
    enabled: true,
    adapters: new Map(),
    adapterFactories: new Map(),
    isAdapterEnabled: () => false,
    setting: (key) => values[key],
    saveSettings: async (patch) => { saves.push(patch); Object.assign(values, patch) },
    status: () => ({ people: 1, groups: 0, conversations: 1 }),
    onChange: () => () => {},
    readPrompt: async () => '',
  }
  const harness = makeHarness(core, dialogs)
  harness.text()
  await flush()
  harness.text()
  for (let i = 0; i < 4; i++) harness.press('', { downArrow: true })
  harness.press('', { return: true })
  harness.press('', { downArrow: true })
  harness.text()
  harness.press('m')
  await flush()
  harness.text()
  assert.ok(selectRequest)
  assert.match(selectRequest.title, /好友会话权限/)
  assert.ok(selectRequest.options.length >= 3)
  assert.ok(selectRequest.options.every((option) => /^option-\d+$/.test(option.id)))
  assert.ok(saves.some((patch) => patch.friendPermissions === 'read-only'))

  harness.press('', { escape: true })
  harness.press('', { downArrow: true })
  harness.press('', { return: true })
  harness.text()
  harness.press('', { return: true })
  await flush()
  harness.text()
  assert.ok(inputRequest)
  assert.match(inputRequest.title, /编辑 名字/)
  assert.ok(saves.some((patch) => patch.displayName === '新名字'))
})
