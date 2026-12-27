import { CORE_SETTINGS, CORE_SETTING_CATEGORIES } from './settings.js'
import {
  applyModelSelect,
  choiceLabel,
  loadTuiChoices,
  modelSelectItems,
  withCurrentOption,
} from './tui-choices.js'
import { permissionOptionsForCore } from './permissions.js'
import { memoryItems } from './memory-ops.js'
import { knowledgeItems } from './knowledge.js'
import { listTrash, restoreTrashEntry } from './trash.js'

export const TUI_SCENE_ID = 'ouk-settings'
export const TUI_COMMAND = 'ouk'

const MODEL_CATEGORY = { id: 'model', label: '模型（高级）' }
const INTERNAL_KEYS = new Set(['enabled', 'avatarHash'])
const MODEL_KEYS = new Set(['chatModel', 'utilityModel', 'prefilterModel'])
const TOP_TABS = [
  { id: 'core', label: '核心' },
  { id: 'people', label: '用户' },
  { id: 'prompts', label: '提示词' },
  { id: 'memory', label: '记忆' },
  { id: 'time', label: '时间' },
  { id: 'adapters', label: '适配器' },
  { id: 'trash', label: '回收站' },
]
const TRASH_KINDS = {
  person: '用户',
  group: '群聊',
  memoryItem: '记忆',
  historyEntry: '原文',
  schedule: '日程',
}

export function tuiCategories() {
  return TOP_TABS.map((item) => ({ ...item }))
}

export function tuiCoreMenuItems(core) {
  return [
    {
      kind: 'kernel',
      id: 'kernel',
      label: '内核总开关',
      value: Boolean(core.enabled),
      hint: '按 Enter 开关内核',
    },
    ...CORE_SETTING_CATEGORIES.map(({ id, label }) => ({
      kind: 'menu',
      id,
      label,
      hint: '按 Enter 打开分类',
    })),
    { kind: 'menu', id: 'model', label: MODEL_CATEGORY.label, hint: '按 Enter 打开分类' },
  ]
}

function specsFor(category) {
  if (category === 'adapters') return []
  if (category === 'model') return CORE_SETTINGS.filter((spec) => spec.category === 'model' && !INTERNAL_KEYS.has(spec.key))
  return CORE_SETTINGS.filter((spec) => spec.category === category && !spec.hidden && !INTERNAL_KEYS.has(spec.key))
}

function adapterItems(core) {
  const rows = []
  const seen = new Set()
  for (const [id, record] of core.adapters?.entries?.() || []) {
    seen.add(id)
    rows.push({
      kind: 'adapter',
      id,
      enabled: Boolean(core.isAdapterEnabled?.(id)),
      state: record?.state || 'unknown',
      error: record?.error || record?.status?.error || '',
    })
  }
  for (const id of core.adapterFactories?.keys?.() || []) {
    if (seen.has(id)) continue
    rows.push({
      kind: 'adapter',
      id,
      enabled: Boolean(core.isAdapterEnabled?.(id)),
      state: 'registered',
      error: '',
    })
  }
  return rows
}

export function tuiItems(core, category, choices = {}) {
  if (category === 'adapters') return adapterItems(core)
  if (category === 'model') return modelSelectItems(core, choices)
  return specsFor(category).map((spec) => {
    const value = core.setting?.(spec.key)
    if (spec.key === 'friendPermissions' || spec.key === 'ownerPermissions') {
      return {
        kind: 'select',
        key: spec.key,
        spec,
        label: spec.label,
        value: String(value ?? ''),
        options: withCurrentOption(permissionOptionsForCore(core), value),
      }
    }
    return {
      kind: 'setting',
      key: spec.key,
      spec,
      label: spec.label,
      value,
    }
  })
}

function historyCount(core, person) {
  if (!core.state) return 0
  return Object.values(core.state.conversations || {})
    .filter((conversation) => conversation.personId === person.id || (person.address && conversation.address === person.address))
    .reduce((sum, conversation) => sum + (conversation.history || []).length, 0)
}

function memoryCount(person) {
  try {
    return memoryItems(person).length
  } catch {
    return 0
  }
}

export function tuiPeopleItems(core) {
  const people = Object.values(core.state?.people || {})
  return people
    .slice()
    .sort((a, b) => Number(Boolean(b.isOwner)) - Number(Boolean(a.isOwner)) || String(a.name || a.id).localeCompare(String(b.name || b.id)))
    .map((person) => ({
      kind: person.kind === 'group' ? 'group' : 'person',
      id: person.id,
      name: person.name || person.id,
      isOwner: Boolean(person.isOwner),
      addresses: (person.identities || []).map((item) => item.address).filter(Boolean),
      members: Array.isArray(person.members) ? person.members.length : 0,
      memoryCount: memoryCount(person),
      historyCount: historyCount(core, person),
    }))
}

export function tuiPromptItems(prompts = {}) {
  return [
    {
      kind: 'prompt',
      id: 'persona',
      label: '人格与说话方式（prompts/persona.md）',
      value: String(prompts.persona || ''),
    },
    {
      kind: 'prompt',
      id: 'limits',
      label: '硬性限制（prompts/limits.md）',
      value: String(prompts.limits || ''),
    },
  ]
}

export function tuiMemoryItems(core) {
  const globalCount = knowledgeItems(core.state || {}).length
  const people = Object.values(core.state?.people || {})
  return [
    {
      kind: 'memory',
      id: 'global',
      label: '全局知识',
      memoryCount: globalCount,
      longMemoryChars: 0,
      historyCount: 0,
    },
    ...people.map((person) => ({
      kind: 'memory',
      id: person.id,
      label: person.name || person.id,
      memoryCount: memoryCount(person),
      longMemoryChars: String(person.longMemory || '').length,
      historyCount: historyCount(core, person),
    })),
  ]
}

function formatTime(at) {
  if (!at) return '未定时间'
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return '时间无效'
  return date.toLocaleString('zh-CN', { hour12: false })
}

function charColumns(ch) {
  const code = ch.codePointAt(0) ?? 0
  if (code === 0 || code < 32 || (code >= 0x7f && code < 0xa0)) return 0
  if ((code >= 0x300 && code <= 0x36f) || (code >= 0x1ab0 && code <= 0x1aff) || (code >= 0x1dc0 && code <= 0x1dff)
    || (code >= 0x20d0 && code <= 0x20ff) || (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0xfe20 && code <= 0xfe2f)
    || code === 0x200b || code === 0xfeff) return 0
  if (code >= 0x1100 && (
    code <= 0x115f || code === 0x2329 || code === 0x232a
    || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
    || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe19) || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1f64f) || (code >= 0x1f900 && code <= 0x1f9ff)
    || (code >= 0x20000 && code <= 0x3fffd)
  )) return 2
  return 1
}

function promptRows(text, width) {
  const chars = Array.from(String(text ?? ''))
  const rows = []
  let start = 0
  let col = 0
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '\n') {
      rows.push({ start, end: i })
      start = i + 1
      col = 0
      continue
    }
    const cells = charColumns(chars[i])
    if (col > 0 && col + cells > width) {
      rows.push({ start, end: i })
      start = i
      col = 0
    }
    col += cells
  }
  rows.push({ start, end: chars.length })
  return { chars, rows }
}

function editorCursorAt(rows, cursor) {
  let rowIndex = 0
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (cursor >= row.start && cursor <= row.end) rowIndex = i
  }
  const row = rows[rowIndex] || { start: 0, end: 0 }
  return { rowIndex, col: Math.max(0, Math.min(cursor - row.start, row.end - row.start)) }
}

function moveEditorCursor(rows, cursor, rowDelta) {
  const position = editorCursorAt(rows, cursor)
  const targetIndex = Math.max(0, Math.min(rows.length - 1, position.rowIndex + rowDelta))
  const target = rows[targetIndex]
  return target.start + Math.min(position.col, target.end - target.start)
}

export function tuiScheduleItems(core) {
  const entries = Array.isArray(core.state?.schedules) ? core.state.schedules.slice() : []
  entries.sort((a, b) => Math.abs(Number(a.at) - Date.now()) - Math.abs(Number(b.at) - Date.now()))
  return entries.map((entry) => {
    const conversation = core.state?.conversations?.[entry.conversationKey] || null
    return {
      kind: 'schedule',
      id: entry.id,
      at: Number(entry.at) || 0,
      everySeconds: Number(entry.everySeconds) || 0,
      name: conversation?.name || entry.chatId || '会话',
      text: String(entry.text || ''),
      note: String(entry.note || ''),
    }
  })
}

export function tuiTrashItems(core) {
  if (!core.state) return []
  return listTrash(core).map((entry) => ({
    kind: 'trash',
    id: entry.id,
    trashKind: entry.kind,
    label: entry.label || entry.id,
    daysLeft: entry.daysLeft,
  }))
}

function formatValue(value) {
  if (typeof value === 'boolean') return value ? '是' : '否'
  const text = String(value ?? '')
  return text === '' ? '（空）' : text
}

function valueText(item) {
  if (item.kind === 'adapter') {
    const meta = [item.state, item.error ? `错误：${item.error}` : ''].filter(Boolean).join(' · ')
    return `[${item.enabled ? 'x' : ' '}] ${item.id}  ${meta}`
  }
  if (item.kind === 'kernel') {
    return `[${item.value ? 'x' : ' '}] ${item.label} · ${item.value ? '开启' : '关闭'}`
  }
  if (item.kind === 'menu') return `> ${item.label}`
  if (item.kind === 'person' || item.kind === 'group') {
    const meta = []
    if (item.isOwner) meta.push('主人')
    if (item.kind === 'group') meta.push(`成员 ${item.members}`)
    else if (item.addresses.length) meta.push(item.addresses.slice(0, 2).join(' / '))
    meta.push(`记忆 ${item.memoryCount}`)
    if (item.historyCount) meta.push(`历史 ${item.historyCount}`)
    return `${item.isOwner ? '*' : '-'} ${item.name}  ${meta.join(' · ')}`
  }
  if (item.kind === 'prompt') {
    const first = String(item.value || '').split('\n')[0].slice(0, 40)
    return `${item.label} · ${[...String(item.value || '')].length} 字${first ? ` · ${first}` : ''}`
  }
  if (item.kind === 'memory') {
    return `${item.label}  记忆 ${item.memoryCount} · 长记忆 ${item.longMemoryChars} 字${item.historyCount ? ` · 历史 ${item.historyCount}` : ''}`
  }
  if (item.kind === 'schedule') {
    return `日程 · ${formatTime(item.at)} · ${item.name} · ${item.text}${item.everySeconds ? ` · 每 ${item.everySeconds} 秒` : ''}`
  }
  if (item.kind === 'trash') {
    return `回收站 · ${TRASH_KINDS[item.trashKind] || item.trashKind} · ${item.label} · 剩余 ${item.daysLeft} 天`
  }
  if (item.kind === 'select') {
    const option = (item.options || []).find((entry) => String(entry.value) === String(item.value ?? ''))
    return `${item.label}: ‹ ${choiceLabel(option) || formatValue(item.value)} ›`
  }
  const box = item.spec.kind === 'bool' ? `[${item.value ? 'x' : ' '}] ` : ''
  return `${box}${item.label}: ${item.spec.kind === 'bool' ? '' : formatValue(item.value)}`
}

function selectedHint(item) {
  if (!item) return ''
  if (item.kind === 'kernel') return '←/→ 关闭/开启 · Enter 切换'
  if (item.kind === 'menu') return '按 Enter 打开该分类'
  if (item.kind === 'adapter') return '←/→ 关闭/开启 · Enter 切换'
  if (item.kind === 'select') return '←/→ 切换选项 · m 打开选项菜单'
  if (item.kind === 'setting') return item.spec?.kind === 'bool' ? '←/→ 关闭/开启 · Enter 切换' : '按 Enter 打开编辑窗口'
  if (item.kind === 'person' || item.kind === 'group') return '用户概览；增删改请在 Web 设置页操作'
  if (item.kind === 'memory') return '记忆概览；查看和编辑记忆请在 Web 设置页操作'
  if (item.kind === 'prompt') return '按 Enter 打开编辑窗口'
  if (item.kind === 'schedule') return '日程概览；创建和修改请在 Web 设置页操作'
  if (item.kind === 'trash') return '按 Enter 恢复这条回收站记录'
  return item.spec?.hint || ''
}

function createTuiScene(core, dialogs) {
  return function OukTuiScene({ React, ui, close }) {
    const h = React.createElement
    const categories = tuiCategories()
    const [tabIndex, setTabIndex] = React.useState(0)
    const [coreView, setCoreView] = React.useState(null)
    const [selected, setSelected] = React.useState(0)
    const [choices, setChoices] = React.useState(null)
    const [prompts, setPrompts] = React.useState({ persona: '', limits: '' })
    const [promptsLoaded, setPromptsLoaded] = React.useState(false)
    const [editing, setEditing] = React.useState(null)
    const [draft, setDraft] = React.useState('')
    const [cursor, setCursor] = React.useState(0)
    const [notice, setNotice] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [, setTick] = React.useState(0)
    const size = ui.useTerminalSize ? ui.useTerminalSize() : { columns: 80, rows: 24 }
    const columns = Math.max(40, Number(size?.columns) || 80)
    const rows = Math.max(12, Number(size?.rows) || 24)
    const editorWidth = Math.max(20, columns - 12)
    const editorPage = Math.max(1, rows - 10)
    const tab = categories[Math.min(tabIndex, categories.length - 1)] || categories[0]
    let items
    if (tab.id === 'core') {
      items = coreView ? tuiItems(core, coreView, choices || {}) : tuiCoreMenuItems(core)
    } else if (tab.id === 'people') {
      items = tuiPeopleItems(core)
    } else if (tab.id === 'prompts') {
      items = tuiPromptItems(prompts)
    } else if (tab.id === 'memory') {
      items = tuiMemoryItems(core)
    } else if (tab.id === 'time') {
      items = tuiScheduleItems(core)
    } else if (tab.id === 'trash') {
      items = tuiTrashItems(core)
    } else {
      items = tuiItems(core, 'adapters', choices || {})
    }
    const safeSelected = Math.min(selected, Math.max(0, items.length - 1))
    const selectedItem = items[safeSelected]
    const bodyRows = Math.max(1, rows - 11)
    const start = Math.max(0, Math.min(Math.max(0, items.length - bodyRows), safeSelected - Math.floor(bodyRows / 2)))
    const visible = items.slice(start, start + bodyRows)

    React.useEffect(() => core.onChange?.(() => setTick((value) => value + 1)), [])
    React.useEffect(() => {
      let alive = true
      loadTuiChoices(core).then((loaded) => {
        if (alive) setChoices(loaded)
      })
      return () => { alive = false }
    }, [])
    React.useEffect(() => {
      let alive = true
      const read = (name) => Promise.resolve()
        .then(() => core.readPrompt?.(name))
        .catch(() => '')
      Promise.all([read('persona'), read('limits')]).then(([persona, limits]) => {
        if (!alive) return
        setPrompts({
          persona: String(persona ?? ''),
          limits: String(limits ?? ''),
        })
        setPromptsLoaded(true)
      })
      return () => { alive = false }
    }, [])

    const refresh = () => setTick((value) => value + 1)

    const run = (action) => {
      if (busy) return
      setBusy(true)
      setNotice('')
      Promise.resolve()
        .then(action)
        .then((message) => {
          if (message) setNotice(message)
        })
        .catch((error) => setNotice(`失败：${error?.message || error}`))
        .finally(() => {
          setBusy(false)
          refresh()
        })
    }

    const moveTab = (delta) => {
      const next = (tabIndex + delta + categories.length) % categories.length
      setTabIndex(next)
      setCoreView(null)
      setSelected(0)
      setEditing(null)
      setDraft('')
      setCursor(0)
      setNotice('')
    }

    const moveSelection = (delta) => {
      if (!items.length) return
      setSelected(Math.max(0, Math.min(items.length - 1, safeSelected + delta)))
    }

    const setKernel = (next) => {
      if (Boolean(core.enabled) === Boolean(next)) return
      run(async () => {
        await core.setEnabled(Boolean(next))
        return `内核已${next ? '开启' : '关闭'}`
      })
    }

    const toggleKernel = () => setKernel(!core.enabled)

    const setAdapter = (item, next) => {
      const id = item.id
      if (Boolean(core.isAdapterEnabled?.(id)) === Boolean(next)) return
      run(async () => {
        await core.setAdapterEnabled?.(id, Boolean(next))
        return `${id} 已${next ? '开启' : '关闭'}`
      })
    }

    const toggleAdapter = (item) => setAdapter(item, !core.isAdapterEnabled?.(item.id))

    const setSettingBool = (item, next) => {
      const key = item.key
      if (Boolean(core.setting?.(key)) === Boolean(next)) return
      run(async () => {
        await core.saveSettings({ [key]: Boolean(next) })
        return `${item.spec.label} 已${next ? '开启' : '关闭'}`
      })
    }

    const toggleSettingBool = (item) => setSettingBool(item, !core.setting?.(item.key))

    const writeSelectValue = async (item, next) => {
      if (MODEL_KEYS.has(item.key)) await applyModelSelect(core, item.key, next)
      else await core.saveSettings({ [item.key]: next })
    }

    const describeSelect = (item, next) => {
      const option = (item.options || []).find((entry) => String(entry.value) === String(next))
      return choiceLabel(option) || String(next ?? '') || '（默认）'
    }

    const chooseSelectValue = (item, next) => {
      run(async () => {
        await writeSelectValue(item, next)
        return `${item.label} 已切换：${describeSelect(item, next)}`
      })
    }

    const cycleSelect = (item, delta) => {
      const options = item.options || []
      if (!options.length) return
      const current = String(item.value ?? '')
      const index = options.findIndex((option) => String(option.value) === current)
      const nextOption = index < 0
        ? options[delta >= 0 ? 0 : options.length - 1]
        : options[(index + delta + options.length) % options.length]
      chooseSelectValue(item, String(nextOption.value ?? ''))
    }

    const openSelectMenu = (item) => {
      if (!item || item.kind !== 'select') return
      if (!dialogs?.select) {
        setNotice('当前环境没有可用的选项菜单')
        return
      }
      const options = item.options || []
      if (!options.length) return
      let menuOptions = options
      if (options.length > 100) {
        menuOptions = options.slice(0, 100)
        const current = String(item.value ?? '')
        const currentIndex = options.findIndex((option) => String(option.value) === current)
        if (currentIndex >= 100) menuOptions[menuOptions.length - 1] = options[currentIndex]
      }
      run(async () => {
        const picked = await dialogs.select({
          title: item.label,
          options: menuOptions.map((option, index) => {
            const label = choiceLabel(option) || String(option.value ?? '') || '（默认）'
            const detail = String(option.label || '')
            return {
              id: `option-${index}`,
              label,
              ...(detail && detail !== label ? { description: detail } : {}),
            }
          }),
          timeoutMs: 120000,
        })
        if (picked === undefined) return ''
        const index = String(picked).startsWith('option-') ? Number(String(picked).slice(7)) : NaN
        const option = menuOptions[index]
        if (!option) return ''
        const next = String(option.value ?? '')
        await writeSelectValue(item, next)
        return `${item.label} 已切换：${describeSelect(item, next)}`
      })
    }

    const beginEdit = (item) => {
      if (busy || !item) return
      if (!dialogs?.input) {
        setNotice('当前环境没有可用的编辑窗口')
        return
      }
      const { key, spec } = item
      const initial = String(core.setting?.(key) ?? '')
      setBusy(true)
      setNotice('')
      Promise.resolve()
        .then(() => dialogs.input({
          title: `编辑 ${spec.label}`,
          initial,
          placeholder: spec.kind === 'number' ? '输入数字' : '输入文本',
          timeoutMs: 300000,
        }))
        .then(async (text) => {
          if (text === undefined) return
          let value = text
          if (spec.kind === 'number') {
            if (String(text).trim() === '' || !Number.isFinite(Number(text))) {
              setNotice(`请输入数字（${spec.label}）`)
              return
            }
            value = Number(text)
          }
          await core.saveSettings({ [key]: value })
          setNotice(`${spec.label} 已保存：${formatValue(core.setting?.(key))}`)
        })
        .catch((error) => setNotice(`失败：${error?.message || error}`))
        .finally(() => {
          setBusy(false)
          refresh()
        })
    }

    const beginPromptEdit = (item) => {
      if (!promptsLoaded) {
        setNotice('提示词读取中…')
        return
      }
      const value = String(prompts[item.id] ?? '')
      setEditing({ kind: 'prompt', name: item.id, label: item.label })
      setDraft(value)
      setCursor(Array.from(value).length)
      setNotice('')
    }

    const insertDraft = (text) => {
      const chars = Array.from(draft)
      const at = Math.max(0, Math.min(cursor, chars.length))
      const added = Array.from(String(text ?? ''))
      setDraft([...chars.slice(0, at), ...added, ...chars.slice(at)].join(''))
      setCursor(at + added.length)
    }

    const deleteDraft = (backward) => {
      const chars = Array.from(draft)
      const at = Math.max(0, Math.min(cursor, chars.length))
      if (backward) {
        if (at <= 0) return
        chars.splice(at - 1, 1)
        setDraft(chars.join(''))
        setCursor(at - 1)
        return
      }
      if (at >= chars.length) return
      chars.splice(at, 1)
      setDraft(chars.join(''))
    }

    const savePrompt = () => {
      if (!editing || editing.kind !== 'prompt' || busy) return
      const { name, label } = editing
      const text = draft
      setBusy(true)
      setNotice('')
      Promise.resolve()
        .then(async () => {
          if (typeof core.writePrompt !== 'function') throw new Error('当前内核不支持提示词编辑')
          await core.writePrompt(name, text)
          core.audit?.(`settings.${name}`, { chars: [...text].length, source: 'tui' })
          core.translator?.kick?.()
          setPrompts((current) => ({ ...current, [name]: text }))
          setEditing(null)
          setDraft('')
          setCursor(0)
          setNotice(`${label} 已保存`)
        })
        .catch((error) => setNotice(`保存失败：${error?.message || error}`))
        .finally(() => {
          setBusy(false)
          refresh()
        })
    }

    const adjustValue = (delta) => {
      if (busy || !selectedItem) return
      if (selectedItem.kind === 'select') {
        cycleSelect(selectedItem, delta)
        return
      }
      if (selectedItem.kind === 'kernel') {
        setKernel(delta > 0)
        return
      }
      if (selectedItem.kind === 'adapter') {
        setAdapter(selectedItem, delta > 0)
        return
      }
      if (selectedItem.kind === 'setting' && selectedItem.spec?.kind === 'bool') {
        setSettingBool(selectedItem, delta > 0)
      }
    }

    const activate = () => {
      if (busy || !selectedItem) return
      if (tab.id === 'core' && !coreView) {
        if (selectedItem.kind === 'kernel') toggleKernel()
        else if (selectedItem.kind === 'menu') {
          setCoreView(selectedItem.id)
          setSelected(0)
          setNotice('')
        }
        return
      }
      if (tab.id === 'prompts') {
        if (selectedItem.kind === 'prompt') beginPromptEdit(selectedItem)
        return
      }
      if (tab.id === 'trash') {
        if (selectedItem.kind !== 'trash') return
        const entry = selectedItem
        run(async () => {
          await restoreTrashEntry(core, entry.id)
          return `已恢复：${entry.label}`
        })
        return
      }
      if (selectedItem.kind === 'select') {
        cycleSelect(selectedItem, 1)
        return
      }
      if (selectedItem.kind === 'adapter') {
        toggleAdapter(selectedItem)
        return
      }
      if (selectedItem.spec?.kind === 'bool') {
        toggleSettingBool(selectedItem)
        return
      }
      if (selectedItem.kind === 'setting') beginEdit(selectedItem)
    }

    ui.useInput((input, key) => {
      if (busy) return
      if (editing?.kind === 'prompt') {
        if (key.escape) {
          setEditing(null)
          setDraft('')
          setCursor(0)
          setNotice('')
          return
        }
        if ((key.ctrl && (input === 's' || input === 'S')) || input === '\x13') {
          savePrompt()
          return
        }
        const layout = promptRows(draft, editorWidth)
        if (key.leftArrow) {
          setCursor(Math.max(0, cursor - 1))
          return
        }
        if (key.rightArrow) {
          setCursor(Math.min(layout.chars.length, cursor + 1))
          return
        }
        if (key.upArrow) {
          setCursor(moveEditorCursor(layout.rows, cursor, -1))
          return
        }
        if (key.downArrow) {
          setCursor(moveEditorCursor(layout.rows, cursor, 1))
          return
        }
        if (key.pageUp) {
          setCursor(moveEditorCursor(layout.rows, cursor, -editorPage))
          return
        }
        if (key.pageDown) {
          setCursor(moveEditorCursor(layout.rows, cursor, editorPage))
          return
        }
        if (key.home) {
          const pos = editorCursorAt(layout.rows, cursor)
          setCursor(layout.rows[pos.rowIndex].start)
          return
        }
        if (key.end) {
          const pos = editorCursorAt(layout.rows, cursor)
          setCursor(layout.rows[pos.rowIndex].end)
          return
        }
        if (key.return) {
          insertDraft('\n')
          return
        }
        if (key.backspace) {
          deleteDraft(true)
          return
        }
        if (key.delete) {
          deleteDraft(false)
          return
        }
        if (key.isPasted && input) {
          insertDraft(input)
          return
        }
        if (input && !key.ctrl && !key.meta && !key.super && !key.tab) insertDraft(input)
        return
      }
      if (coreView && key.escape) {
        setCoreView(null)
        setSelected(0)
        setNotice('')
        return
      }
      if (key.escape || input === 'q') {
        close()
        return
      }
      if (key.tab) {
        moveTab(key.shift ? -1 : 1)
        return
      }
      if (key.leftArrow) {
        adjustValue(-1)
        return
      }
      if (key.rightArrow) {
        adjustValue(1)
        return
      }
      if (key.upArrow || input === 'k') {
        moveSelection(-1)
        return
      }
      if (key.downArrow || input === 'j') {
        moveSelection(1)
        return
      }
      if (input === 'm') {
        openSelectMenu(selectedItem)
        return
      }
      if (input === 's') {
        toggleKernel()
        return
      }
      if (key.return) {
        activate()
        return
      }
      if (input === 'r') {
        refresh()
        setNotice('已刷新')
      }
    })

    if (editing?.kind === 'prompt') {
      const layout = promptRows(draft, editorWidth)
      const cursorPos = editorCursorAt(layout.rows, cursor)
      const bodyLimit = Math.max(4, rows - 10)
      const maxFirst = Math.max(0, layout.rows.length - bodyLimit)
      const firstRow = Math.max(0, Math.min(cursorPos.rowIndex - Math.floor(bodyLimit / 2), maxFirst))
      const visibleRows = layout.rows.slice(firstRow, firstRow + bodyLimit).map((row, index) => {
        const absolute = firstRow + index
        const rowChars = layout.chars.slice(row.start, row.end)
        let content = rowChars.join('')
        if (absolute === cursorPos.rowIndex) {
          const col = Math.min(cursorPos.col, rowChars.length)
          content = [...rowChars.slice(0, col), '▏', ...rowChars.slice(col)].join('')
        }
        return h(
          ui.Text,
          {
            key: `prompt-row-${absolute}`,
            wrap: 'truncate-end',
            color: absolute === cursorPos.rowIndex ? 'cyan' : undefined,
          },
          `${String(absolute + 1).padStart(3, ' ')} ${content || ' '}`,
        )
      })
      return h(
        ui.Box,
        { flexDirection: 'column', paddingX: 1 },
        h(
          ui.Box,
          { flexDirection: 'column', borderStyle: 'round', borderColor: 'cyan', paddingX: 1 },
          h(ui.Text, { bold: true, color: 'cyan', wrap: 'truncate-end' }, `编辑提示词 · ${editing.label}`),
          h(ui.Text, { dimColor: true, wrap: 'truncate-end' }, `第 ${cursorPos.rowIndex + 1}/${layout.rows.length} 行 · ${layout.chars.length} 字`),
          h(ui.Text, { dimColor: true, wrap: 'truncate-end' }, '─'.repeat(Math.max(4, editorWidth))),
          ...visibleRows,
          notice ? h(ui.Text, { color: 'yellow', wrap: 'truncate-end' }, notice) : null,
          busy ? h(ui.Text, { dimColor: true }, '保存中…') : null,
          h(ui.Text, { dimColor: true, wrap: 'truncate-end' }, '←/→ 移动 · ↑/↓ 换行移动 · Home/End 行首尾 · PgUp/PgDn 翻页 · Ctrl+S 保存 · Esc 取消'),
        ),
      )
    }

    const status = core.status?.() || {}
    const summary = `内核${core.enabled ? '开启' : '关闭'} · 用户 ${status.people ?? 0} · 群 ${status.groups ?? 0} · 会话 ${status.conversations ?? 0}`
    const tabs = categories.map((item) => (item.id === tab.id ? `[${item.label}]` : item.label)).join(' ')
    const rule = '─'.repeat(Math.max(4, columns - 4))
    const coreCategory = coreView === 'model'
      ? MODEL_CATEGORY
      : CORE_SETTING_CATEGORIES.find((item) => item.id === coreView)
    const breadcrumb = tab.id === 'core' && coreCategory
      ? `核心 › ${coreCategory.label}`
      : tab.label
    const lines = visible.map((item, index) => {
      const absolute = start + index
      const isSelected = absolute === safeSelected
      return h(
        ui.Text,
        {
          key: `${tab.id}:${coreView || ''}:${absolute}:${item.key || item.id}`,
          color: isSelected ? 'cyan' : undefined,
          bold: isSelected,
          wrap: 'truncate-end',
        },
        `${isSelected ? '›' : ' '} ${valueText(item)}`,
      )
    })
    const hint = selectedHint(selectedItem)
    const emptyText = tab.id === 'core' && coreView
      ? '（此分组没有可编辑项）'
      : tab.id === 'people'
        ? '（还没有用户）'
        : tab.id === 'memory'
          ? '（没有记忆项）'
          : tab.id === 'time'
            ? '（没有日程）'
            : tab.id === 'trash'
              ? '（回收站是空的）'
              : '（此分组没有可编辑项）'

    return h(
      ui.Box,
      { flexDirection: 'column', paddingX: 1 },
      h(ui.Text, { bold: true, color: 'cyan', wrap: 'truncate-end' }, 'Ouk core'),
      h(ui.Text, { dimColor: true, wrap: 'truncate-end' }, `${breadcrumb} · ${summary}`),
      h(ui.Text, { wrap: 'truncate-end' }, tabs),
      h(ui.Text, { dimColor: true, wrap: 'truncate-end' }, rule),
      ...(lines.length ? lines : [h(ui.Text, { key: 'empty', dimColor: true }, emptyText)]),
      hint ? h(ui.Text, { key: 'hint', dimColor: true, wrap: 'truncate-end' }, hint) : null,
      busy ? h(ui.Text, { key: 'busy', dimColor: true }, '处理中…') : null,
      notice ? h(ui.Text, { key: 'notice', color: 'yellow', wrap: 'truncate-end' }, notice) : null,
      h(
        ui.Text,
        { dimColor: true, wrap: 'truncate-end' },
        '↑/↓ 选择 · ←/→ 调整选项 · Tab/Shift+Tab 切换顶部标签 · Enter 打开/修改 · m 选项菜单 · Esc 返回 · s 内核开关 · q 退出',
      ),
    )
  }
}

export function registerTui(tuiCtx, core) {
  const scenes = tuiCtx.tuiScenes
  const commands = tuiCtx.commands
  if (!scenes?.register || !commands?.register) return false
  const dialogs = tuiCtx.tuiDialogs ? {
    input: (request) => tuiCtx.tuiDialogs.input(request),
    select: (request) => tuiCtx.tuiDialogs.select(request),
  } : null
  const scene = createTuiScene(core, dialogs)
  const disposeScene = scenes.register({
    id: TUI_SCENE_ID,
    title: 'Ouk 内核设置',
    component: scene,
  })
  const disposeCommand = commands.register({
    name: TUI_COMMAND,
    description: '打开 Ouk 内核设置',
    handler() {
      try {
        if (!scenes.open(TUI_SCENE_ID)) return { kind: 'error', text: 'Ouk 设置暂时无法打开' }
        return { kind: 'success' }
      } catch (error) {
        return { kind: 'error', text: `Ouk 设置暂时无法打开：${error?.message || error}` }
      }
    },
  })
  const dispose = () => {
    disposeCommand?.()
    disposeScene?.()
  }
  if (typeof tuiCtx.effect === 'function') tuiCtx.effect(() => dispose)
  else dispose()
  return true
}
