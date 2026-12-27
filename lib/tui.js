import { CORE_SETTINGS, CORE_SETTING_CATEGORIES } from './settings.js'
import {
  PERMISSION_OPTIONS,
  applyModelSelect,
  choiceLabel,
  loadTuiChoices,
  modelSelectItems,
  withCurrentOption,
} from './tui-choices.js'

export const TUI_SCENE_ID = 'ouk-settings'
export const TUI_COMMAND = 'ouk'

const MODEL_CATEGORY = { id: 'model', label: '模型（高级）' }
const INTERNAL_KEYS = new Set(['enabled', 'avatarHash'])

export function tuiCategories() {
  return [
    { id: 'adapters', label: '适配器' },
    ...CORE_SETTING_CATEGORIES.map(({ id, label }) => ({ id, label })),
    MODEL_CATEGORY,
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
    if (spec.key === 'friendPermissions') {
      return {
        kind: 'select',
        key: spec.key,
        spec,
        label: spec.label,
        value: String(value ?? ''),
        options: withCurrentOption(PERMISSION_OPTIONS, value),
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
  if (item.kind === 'select') {
    const option = (item.options || []).find((entry) => String(entry.value) === String(item.value ?? ''))
    return `${item.label}: ‹ ${choiceLabel(option) || formatValue(item.value)} ›`
  }
  const box = item.spec.kind === 'bool' ? `[${item.value ? 'x' : ' '}] ` : ''
  return `${box}${item.label}: ${item.spec.kind === 'bool' ? '' : formatValue(item.value)}`
}

function selectedHint(item) {
  if (!item) return ''
  if (item.kind === 'adapter') return '按 Enter 切换该适配器的开关'
  if (item.kind === 'select') return '按 Enter 切换选项'
  return item.spec.hint || ''
}

function createTuiScene(core) {
  return function OukTuiScene({ React, ui, close }) {
    const h = React.createElement
    const categories = tuiCategories()
    const [tabIndex, setTabIndex] = React.useState(0)
    const [selected, setSelected] = React.useState(0)
    const [choices, setChoices] = React.useState(null)
    const [editing, setEditing] = React.useState(null)
    const [draft, setDraft] = React.useState('')
    const [notice, setNotice] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [, setTick] = React.useState(0)
    const size = ui.useTerminalSize ? ui.useTerminalSize() : { columns: 80, rows: 24 }
    const columns = Math.max(40, Number(size?.columns) || 80)
    const rows = Math.max(12, Number(size?.rows) || 24)
    const tab = categories[Math.min(tabIndex, categories.length - 1)] || categories[0]
    const items = tuiItems(core, tab.id, choices || {})
    const safeSelected = Math.min(selected, Math.max(0, items.length - 1))
    const selectedItem = items[safeSelected]
    const bodyRows = Math.max(1, rows - 10)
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
      setSelected(0)
      setEditing(null)
      setDraft('')
      setNotice('')
    }

    const moveSelection = (delta) => {
      if (!items.length) return
      setSelected(Math.max(0, Math.min(items.length - 1, safeSelected + delta)))
    }

    const toggleKernel = () => {
      run(async () => {
        const next = !core.enabled
        await core.setEnabled(next)
        return `内核已${next ? '开启' : '关闭'}`
      })
    }

    const beginEdit = (item) => {
      setEditing({ key: item.key, spec: item.spec })
      const value = core.setting?.(item.key)
      setDraft(value === undefined || value === null ? '' : String(value))
      setNotice('')
    }

    const submitEdit = () => {
      if (!editing) return
      const { key, spec } = editing
      let value = draft
      if (spec.kind === 'number') {
        if (draft.trim() === '' || !Number.isFinite(Number(draft))) {
          setNotice(`请输入数字（${spec.label}）`)
          return
        }
        value = Number(draft)
      }
      setEditing(null)
      setDraft('')
      run(async () => {
        await core.saveSettings({ [key]: value })
        return `${spec.label} 已保存：${formatValue(core.setting?.(key))}`
      })
    }

    const activate = () => {
      if (busy || !selectedItem) return
      if (selectedItem.kind === 'select') {
        const options = selectedItem.options || []
        if (!options.length) return
        const current = String(selectedItem.value ?? '')
        let index = options.findIndex((option) => String(option.value) === current)
        const nextOption = options[(index + 1) % options.length]
        const key = selectedItem.key
        const next = String(nextOption.value ?? '')
        run(async () => {
          if (key === 'chatModel' || key === 'utilityModel' || key === 'prefilterModel') {
            await applyModelSelect(core, key, next)
          } else {
            await core.saveSettings({ [key]: next })
          }
          return `${selectedItem.label} 已切换：${choiceLabel(nextOption)}`
        })
        return
      }
      if (selectedItem.kind === 'adapter') {
        const id = selectedItem.id
        const next = !core.isAdapterEnabled?.(id)
        run(async () => {
          await core.setAdapterEnabled(id, next)
          return `${id} 已${next ? '开启' : '关闭'}`
        })
        return
      }
      if (selectedItem.spec.kind === 'bool') {
        const key = selectedItem.key
        const next = !core.setting?.(key)
        run(async () => {
          await core.saveSettings({ [key]: next })
          return `${selectedItem.spec.label} 已${next ? '开启' : '关闭'}`
        })
        return
      }
      beginEdit(selectedItem)
    }

    ui.useInput((input, key) => {
      if (editing) {
        if (key.escape) {
          setEditing(null)
          setDraft('')
          return
        }
        if (key.return) {
          submitEdit()
          return
        }
        if (key.backspace || key.delete) {
          setDraft((value) => [...value].slice(0, -1).join(''))
          return
        }
        if (input && !key.ctrl && !key.meta && !key.super) {
          const text = input.replace(/[\r\n]+/g, ' ')
          if (text) setDraft((value) => value + text)
        }
        return
      }
      if (key.escape || input === 'q') {
        close()
        return
      }
      if (busy) return
      if (key.leftArrow || input === 'h') {
        moveTab(-1)
        return
      }
      if (key.rightArrow || input === 'l' || key.tab) {
        moveTab(key.shift ? -1 : 1)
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

    const status = core.status?.() || {}
    const summary = `内核${core.enabled ? '开启' : '关闭'} · 用户 ${status.people ?? 0} · 群 ${status.groups ?? 0} · 会话 ${status.conversations ?? 0}`
    const tabs = categories.map((item) => (item.id === tab.id ? `[${item.label}]` : item.label)).join(' ')
    const rule = '─'.repeat(Math.max(4, columns - 4))
    const lines = visible.map((item, index) => {
      const absolute = start + index
      const isSelected = absolute === safeSelected
      return h(
        ui.Text,
        {
          key: `${tab.id}:${absolute}:${item.key || item.id}`,
          color: isSelected ? 'cyan' : undefined,
          bold: isSelected,
          wrap: 'truncate-end',
        },
        `${isSelected ? '›' : ' '} ${valueText(item)}`,
      )
    })
    const hint = selectedHint(selectedItem)

    return h(
      ui.Box,
      { flexDirection: 'column', paddingX: 1 },
      h(ui.Text, { bold: true, color: 'cyan', wrap: 'truncate-end' }, 'Ouk 内核设置'),
      h(ui.Text, { dimColor: true, wrap: 'truncate-end' }, summary),
      h(ui.Text, { wrap: 'truncate-end' }, tabs),
      h(ui.Text, { dimColor: true, wrap: 'truncate-end' }, rule),
      ...(lines.length ? lines : [h(ui.Text, { key: 'empty', dimColor: true }, '（此分组没有可编辑项）')]),
      hint ? h(ui.Text, { key: 'hint', dimColor: true, wrap: 'truncate-end' }, hint) : null,
      editing ? h(ui.Text, { key: 'edit', color: 'yellow', wrap: 'truncate-end' }, `${editing.spec.label}: ${draft}▏`) : null,
      busy ? h(ui.Text, { key: 'busy', dimColor: true }, '处理中…') : null,
      notice ? h(ui.Text, { key: 'notice', color: 'yellow', wrap: 'truncate-end' }, notice) : null,
      h(
        ui.Text,
        { dimColor: true, wrap: 'truncate-end' },
        editing ? 'Enter 保存 · Esc 取消 · 退格删除' : '↑/↓ 选择 · ←/→/Tab 切换标签页 · Enter 修改/切换选项 · s 开关内核 · r 刷新 · q 退出',
      ),
    )
  }
}

export function registerTui(tuiCtx, core) {
  const scenes = tuiCtx.tuiScenes
  const commands = tuiCtx.commands
  if (!scenes?.register || !commands?.register) return false
  const scene = createTuiScene(core)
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
