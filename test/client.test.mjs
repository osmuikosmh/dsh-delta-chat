import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const file = path.join(import.meta.dirname, '..', 'lib', 'client.js')

function load(filePath) {
  const source = fs.readFileSync(filePath, 'utf8')
  let definition
  globalThis.window = { __ModuleLoader__: { load: (def) => { definition = def } } }
  // The bundle is an expression, not a module: evaluate it as a script.
  new Function(source)() // eslint-disable-line no-new-func
  assert.ok(definition, 'bundle registers itself with __ModuleLoader__')
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useLayoutEffect: () => {},
    useRef: (value) => ({ current: value }),
    Fragment: 'fragment',
  }
  return { ...definition.factory((name) => react), bundleId: definition.id }
}

test('every bare hook the bundle uses is destructured from React', () => {
  const source = fs.readFileSync(file, 'utf8')
  const imported = source.match(/const \{([^}]*)\} = React/)?.[1] || ''
  for (const hook of ['useState', 'useEffect', 'useCallback', 'useMemo', 'useRef', 'useLayoutEffect']) {
    const bare = new RegExp(`(^|[^.\\w])${hook}\\s*\\(`, 'm').test(source)
    if (!bare) continue
    assert.ok(imported.includes(hook), `${hook} is used but not destructured: it would be undefined at runtime`)
  }
})

test('core client registers the Ouk core settings section', () => {
  const mod = load(file)
  assert.equal(mod.bundleId, 'dsh-ouk-core', 'bundle id must match the package name')
  assert.deepEqual(mod.inject, ['slots'])
  const sections = []
  const tabs = []
  const injections = []
  const ctx = {
    slots: {
      inject: (name, run) => { injections.push(name); run() },
      register: (declaration, Component) => {
        if (declaration.name === 'settings.section') sections.push({ id: declaration.id, label: declaration.label?.(), children: declaration.children, Component })
        else tabs.push({ slot: declaration.name, id: declaration.id, Component })
      },
    },
  }
  mod.apply(ctx)
  assert.deepEqual(injections, ['ouk.settings.tab', 'settings.section'])
  assert.equal(sections.length, 1)
  assert.equal(tabs.length, 1, 'the bundled Delta Chat card registers into the adapters tab')
  assert.equal(tabs[0].slot, 'ouk.settings.tab')
  assert.equal(tabs[0].id, 'delta-chat')
  assert.equal(typeof tabs[0].Component, 'function')
  assert.equal(sections[0].id, 'ouk-core')
  assert.equal(sections[0].label, 'Ouk core')
  assert.equal(typeof sections[0].Component, 'function')
  assert.deepEqual(sections[0].children, { 'ouk.settings.tab': { kind: 'list', scope: 'root' } },
    'adapters need a declared child slot, or the tab renders "还没有适配器"')
})

test('the section renders before any data arrives', () => {
  const mod = load(file)
  const sections = []
  mod.apply({ slots: { inject: (n, run) => run(), register: (declaration, Component) => sections.push({ declaration, Component }) } })
  const tree = sections[0].Component({})
  assert.equal(tree.type, 'div', 'renders a container instead of throwing')
})

test('the memory editor dialog is actually mounted, not just built', () => {
  const source = fs.readFileSync(file, 'utf8')
  // Building `editForm` and never returning it was a real bug: the pencil icon
  // flipped state and nothing appeared.
  assert.match(source, /const editForm = editDialog/, 'editForm is built')
  assert.match(source, /\n\s+editForm,\n/, 'editForm is rendered by its component')
  assert.match(source, /createPortal\(editDialog, themeHost\(wrapRef\.current\)/, 'dialog escapes the transformed settings page into the themed ancestor')
})

test('narrow screens get their own layout, not just smaller type', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /function useNarrow\(breakpoint = 520\)/, 'viewport hook exists')
  assert.match(source, /columns: narrow \? 1 : 2/, 'memory cards drop to one column')
  assert.match(source, /flexDirection: narrow \? "column" : "row"/, 'rows stack instead of crushing')
  assert.match(source, /gridTemplateColumns: narrow \? "auto minmax\(0, 1fr\)"/, 'level/weight inputs stack')
})

test('memory and schedule dialogs block invalid input before calling the API', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /memoryIssues\.length > 0, onClick: save/, 'memory save is disabled while the draft is invalid')
  assert.match(source, /disabled: busy === "long" \|\| longIssues\.length > 0/, 'long memory save is disabled while too long')
  assert.match(source, /disabled: scheduleIssues\.length > 0, onClick: saveSchedule/, 'schedule save is disabled while the draft is invalid')
  assert.match(source, /disabled: conversationOptions\.length === 0, onClick: \(\) => openSchedule\(null\)/, 'no conversation means no add button')
  assert.match(source, /TEXTS\.scheduleNoConversation/, 'the page explains why adding is blocked')
  for (const issue of ['先选中要给哪个会话', '这个时间已经过去了', '重复间隔必须是 1 分钟以上的整数分钟', '等级只能是 1、2、3 中的一个整数', '权重必须是 0 到 1000 之间的整数', '触发词最多 8 个']) {
    assert.ok(source.includes(issue), `client validation mentions ${issue}`)
  }
})

test('the plugin page scrollbar is reserved as well', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /closest\?\.\('\[data-plugin-body\], \[class\*="pageBody"\]'\)/, 'finds the plugin manager page body')
  assert.match(source, /host\.style\.overflowY = "scroll"/, 'reserves its scrollbar')
})

test('the self-evolution card exposes usage, manual runs and skill drafts', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /TEXTS\.evolveTitle/)
  assert.match(source, /TEXTS\.evolveCalls/)
  assert.match(source, /runEvolve/)
  assert.match(source, /promoteSkill/)
  assert.match(source, /evolveDrafts/)
  assert.match(source, /TEXTS\.evolveReflect/)
  assert.match(source, /TEXTS\.evolveConsolidate/)
})

test('the Delta card explains start failures and never tells users to restart to register', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.doesNotMatch(source, /点“重启”会申请一个/, 'the old misleading fallback is gone')
  assert.match(source, /state\?\.error/, 'the card reads the real adapter error')
  assert.match(source, /DELTA_T\.errorTitle/, 'the error card has a title')
  assert.match(source, /deltaProblemHint\(problem\)/, 'the card shows a remediation hint')
  assert.match(source, /DELTA_T\.rpcHint/, 'missing RPC engines get install/config guidance')
  assert.match(source, /DELTA_T\.apiHint/, 'a dead settings endpoint gets plugin/restart guidance')
  assert.match(source, /DELTA_T\.retry/, 'users can retry starting the adapter themselves')
  assert.match(source, /JSON\.stringify\(\{ action, \.\.\.payload \}\)/, 'saveSettings payload reaches the API')
})

test('model pickers group models by provider and the evolution card is readable in dark mode', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /utility: "辅助模型"/)
  assert.match(source, /utilityHint:/)
  assert.match(source, /TEXTS\.modelPick/, 'model dropdown has a visible caption')
  assert.match(source, /options\.push\(\{ type: "label", id: `provider:\$\{provider\}`, text: group\.name \}\)/, 'provider headings use the host menu label entry')
  assert.match(source, /selectedLabel: `\$\{modelName\} · \$\{providerName\}`/, 'the closed trigger keeps the model and provider name readable')
  assert.match(source, /minWidthFromAnchor: !inlineMenu/, 'portaled menus are at least as wide as their trigger')
  assert.match(source, /const modelPicker = \(current, onChange, \{ lowEffort = false \} = \{\}\)/, 'model and effort controls share one responsive row')
  assert.match(source, /prefilter: "第一层过滤模型"/)
  assert.match(source, /setPrefilter/, 'first-stage filter model picker persists its choice')
  assert.match(source, /flex: narrow \? "0 0 auto" : "1 1 200px"/, 'narrow model fields do not inherit a 200px vertical flex basis')
  assert.match(source, /background: "var\(--dsw-alias-bg-layer-2\)"/, 'cards have a visible surface in dark mode')
  assert.match(source, /color: "var\(--dsw-alias-label-secondary\)"/, 'secondary text no longer falls back to the dimmest token')
  assert.match(source, /sectionTitle:/, 'card headings use a readable primary style')
  assert.doesNotMatch(source, /setPersonModel/, 'users and groups cannot override the global chat model')
})

test('group memory history labels each speaker below their bubble', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /showSender = false/)
  assert.match(source, /showSender: person\?\.kind === "group"/)
  assert.match(source, /entry\.name \|\| entry\.personId \|\| "群成员"/)
})

test('adapter cards show the command prefixes declared by each adapter', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /commandPrefixes: "命令前缀"/)
  assert.match(source, /commandPrefixKernel: "内核前缀"/)
  assert.match(source, /commandPrefixAdapter: "适配器前缀"/)
  assert.match(source, /commandPrefixNone: "无"/)
  assert.match(source, /adapter\.commandPrefixes/, 'the card reads prefixes from the adapter state')
  assert.match(source, /TEXTS\.commandPrefixUnavailable/, 'a not-yet-started adapter explains why prefixes are missing')
  assert.match(source, /kernel\.join\("、"\)/, 'kernel prefixes are listed readably')
  assert.match(source, /own\.join\("、"\)/, 'adapter prefixes are listed readably')
})

test('Delta settings stay on the delta-chat card when other adapters come first', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /const foldable = adapter\.id === "delta-chat" && adapterTree/)
  assert.doesNotMatch(source, /const foldable = index === 0 && adapterTree/,
    'a newly added adapter must not steal the Delta settings card by load order')
})

test('unsaved settings drafts survive background refreshes until save', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /dirtyConfigRef\.current\.add\(key\)/, 'setting edits are marked dirty')
  assert.match(source, /if \(!dirtyConfigRef\.current\.size\) return incoming/, 'a refresh replaces only a clean config draft')
  assert.match(source, /dirtyConfigRef\.current\.clear\(\)/, 'saving clears the config dirty set')
  assert.match(source, /dirtyPromptsRef\.current\[key\] = true/, 'prompt edits are guarded too')
  assert.match(source, /dirtyRef\.current\.add\(field\.key\)/, 'Delta setting edits are marked dirty')
  assert.match(source, /dirtyRef\.current\.clear\(\)/, 'saving Delta settings clears its dirty set')
})

test('the people tab requires a second click and offers adapter-only or full deletion', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /const \[deleteConfirm, setDeleteConfirm\] = useState\(null\)/)
  assert.match(source, /const removePerson = async \(person, scope, extra = null\) =>/)
  assert.match(source, /call\("deletePerson", \{ personId: person\.id, scope, confirm: true \}\)/)
  assert.match(source, /deleteAdapterOnly: "仅删适配器联系人"/)
  assert.match(source, /deleteBoth: "适配器 \+ 内核都删"/)
  assert.match(source, /armed \? null : h\(Button/)
  assert.match(source, /setDeleteNotice\(""\); setDeleteConfirm\(person\.id\)/)
  assert.match(source, /TEXTS\.deleteAdapterOnly/)
  assert.match(source, /TEXTS\.deleteBoth/)
  assert.match(source, /role: "status"/)
  assert.match(source, /TEXTS\.deleteMergedOne/)
  assert.match(source, /TEXTS\.deleteMergedGroup/)
  assert.match(source, /mergeScope: "group"/)
  assert.match(source, /splitPeople/)
  assert.match(source, /TEXTS\.splitConfirm/)
  assert.match(source, /TAB_IDS = \["core", "people", "prompts", "memory", "time", "adapters", "trash"\]/)
  assert.match(source, /trash: "回收站"/)
  assert.match(source, /id === "trash" \? trashTab/)
  assert.match(source, /data-ouk-panel": "trash"/)
  assert.doesNotMatch(source, /title: TEXTS\.trashTitle, hint:/)
  assert.match(source, /TEXTS\.trashRestore/)
  assert.match(source, /TEXTS\.trashPurge/)
})

test('the people tab shows kernel user ids and validates id merges', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /personId: "内核用户 ID"/)
  assert.match(source, /TEXTS\.personId/)
  assert.match(source, /merge: "合并到此用户"/)
  assert.match(source, /mergeTargetId: "要并入的用户 id"/)
  assert.match(source, /const \[mergeError, setMergeError\] = useState\(\{\}\)/)
  assert.match(source, /const mergePerson = async \(person\) =>/)
  assert.match(source, /if \(!targetId\) return fail\(TEXTS\.mergeNeedId\)/)
  assert.match(source, /if \(targetId === person\.id\) return fail\(TEXTS\.mergeSelf\)/)
  assert.match(source, /state\?\.people \|\| \[\]\)\.some\(\(item\) => item\.id === targetId\)/)
  assert.match(source, /call\("mergePeople", \{ fromId: targetId, toId: person\.id \}\)/)
  assert.match(source, /setMerge\(\(current\) => \(\{ \.\.\.current, \[person\.id\]: "" \}\)\)/)
  assert.match(source, /mergeError\[person\.id\]/)
  assert.doesNotMatch(source, /call\("linkIdentity"/)
})

test('the core page offers DSH agent presets like the IM connector', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /agentPreset: "Agent 预设"/)
  assert.match(source, /agentPresetDefault: "DSH 默认"/)
  assert.match(source, /const agentPresets = state\?\.agentPresets \|\|/)
  assert.match(source, /testId: "agent-preset"/)
  assert.match(source, /current: state\?\.agentPreset \|\| ""/)
  assert.match(source, /runAction\("saveConfig", \{ values: \{ agentPreset: value \|\| "" \} \}\)/)
  assert.match(source, /TEXTS\.agentPresetHint/)
  assert.match(source, /TEXTS\.agentPresetUnavailable/)
  assert.match(source, /portal: !inlineMenu/)
  assert.doesNotMatch(source, /portal: false/)
})

test('memory tab shows merged source users and labels each source transcript', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /const mergedUserLabel = \(person\) =>/)
  assert.match(source, /names\.join\(" · "\)/)
  assert.match(source, /title: memoryLabel\(person\)/)
  assert.match(source, /function HistorySourceList\(/)
  assert.match(source, /source\.name\} · \$\{TEXTS\.history\}/)
  assert.match(source, /mergedUsers: person\.mergedUsers \|\| \[\]/)
  assert.match(source, /conversationKey: entry\.conversationKey/)
  assert.match(source, /conversationKey: editing\.conversationKey/)
  assert.match(source, /const historyEntryKey = \(entry\) =>/)
  assert.match(source, /items\.find\(\(item\) => historyEntryKey\(item\) === key\)/)
})

test('groups are shown in memory and people tabs with their own labels', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /const groupChatName = \(person\) =>/)
  assert.match(source, /const memoryLabel = \(person\) => person\?\.kind === "global"/)
  assert.match(source, /群聊 · \$\{groupChatName\(person\)\}/)
  assert.match(source, /const peopleLabel = \(person\) => person\?\.kind === "group"/)
  assert.match(source, /群聊 · \$\{groupChatName\(person\)\}/)
  assert.match(source, /const groups = state\?\.groups \|\| \[\]/)
  assert.match(source, /const memoryTargets = \[globalKnowledge, \.\.\.people, \.\.\.groups\]/)
  assert.match(source, /const peopleTargets = \[\.\.\.people, \.\.\.groups\]/)
  assert.match(source, /kind: "global"/)
  assert.match(source, /globalKnowledge: "全局知识"/)
  assert.match(source, /person\?\.kind === "global" \? null/)
  assert.match(source, /kind: person\.kind \|\| "user"/)
  assert.match(source, /const isGroup = person\.kind === "group"/)
  assert.match(source, /群成员：\$\{person\.members \|\| 0\} 人/)
  assert.match(source, /deleteGroupConfirm:/)
  assert.match(source, /deleteGroup: "删除群聊"/)
  assert.match(source, /isGroup \? deleteControl : person\.isOwner \? null : deleteControl/)
  assert.match(source, /isGroup \? null : h\("div", \{ style: css\.muted \}, TEXTS\.merge\)/)
  assert.match(source, /TEXTS\.deleteGroup\)/)
  assert.doesNotMatch(source, /TEXTS\.style/)
  assert.doesNotMatch(source, /saveStyle/)
  assert.doesNotMatch(source, /风格覆盖/)
})

test('permission selectors use the DSH catalog and include owner permissions', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /state\?\.permissionOptions/, 'the client must render the catalog returned by the API')
  assert.match(source, /field\.key === "friendPermissions" \|\| field\.key === "ownerPermissions"/)
  assert.match(source, /item\.badge/, 'Auto review needs its EXP badge')
  assert.match(source, /"auto":/, 'Auto review needs an icon entry')
  assert.match(source, /return h\(Dropdown, \{\s*testId: "permission"/, 'the picker must use the host Dropdown/Menu instead of a hand-built absolute menu')
  assert.doesNotMatch(source, /ouk-perm-menu/, 'the settings page transform clips hand-built menus')
  assert.match(source, /require\("@deepseek-ai\/dsh-client-ui-primitives\/client"\)/, 'the browser client entry supplies Menu; the package root is the host entry')
  assert.match(source, /if \(groups\.length === 0\) groups\.push\(\{ label: null, options: \[\] \}\)/, 'the native select fallback must handle an option list without a leading label')
  assert.match(source, /CSS\.supports\("position-anchor: --ouk-anchor"\)/, 'browsers without CSS anchor positioning must use the native select fallback')
  assert.match(source, /inlineMenu: true/, 'the permission picker renders the host Menu in its folded card instead of using a portaled anchor')
  assert.match(source, /portal: !inlineMenu/, 'the inline permission menu stays in the folding card so host anchor positioning is not involved')
  assert.match(source, /const permissionSelect = \(value, onChange\) =>/, 'the permission selector must be a plain render helper, like modelSelect')
  assert.match(source, /permissionSelect\(draft\[field\.key\] \|\| field\.fallback/, 'permission controls are rendered directly so their open state survives settings refreshes')
  assert.doesNotMatch(source, /h\(PermissionSelect/, 'a component declared inside the settings render gets remounted on every refresh and closes the menu')
  assert.match(source, /placeholder: TEXTS\.permissionPlaceholder,\s*align: "start",\s*inlineMenu: true,/, 'the wide permission control keeps the menu under its left edge like the other dropdowns')
  assert.match(source, /data-ouk-dropdown="permission"\]\[aria-expanded="true"/, 'the folding card must stop clipping the open inline permission menu')
  assert.doesNotMatch(source, /matchMedia\("\(max-width: 760px\)"\)/, 'phone widths keep the DSH Menu instead of the native select fallback')
})

test('core settings are grouped into collapsible cards collapsed by default', () => {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(source, /function FoldCard\(\{ title, hint, children, testId \}\)/)
  assert.match(source, /function FoldCard[\s\S]*?const \[open, setOpen\] = useState\(false\)/)
  assert.match(source, /settingCategories\.map\(\(category\) =>/)
  assert.match(source, /testId: `settings-\$\{category\.id\}`/)
  assert.match(source, /data-ouk-fold/)
  assert.match(source, /TEXTS\.coreStatusTitle/)
})

test('the user tab previews cache cleanup and asks for confirmation before deleting', () => {
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /clearCache: "清理缓存"/)
  assert.match(source, /const clearCacheAction = async \(person, action\) =>/)
  assert.match(source, /const data = await call\(action, \{ personId: person\.id \}\)/)
  assert.match(source, /clearCachePending\[person\.id\]/)
  assert.match(source, /confirmClearCacheFor\(person\)/)
  assert.match(source, /cancelClearCacheFor\(person\)/)
  assert.match(source, /TEXTS\.clearCacheConfirm/)
  assert.match(source, /result\.needsConfirm/)
  assert.match(source, /clearCacheNotice\[person\.id\]/)
})
