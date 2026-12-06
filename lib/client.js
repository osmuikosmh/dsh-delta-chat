window.__ModuleLoader__.load({
  id: "dsh-delta-chat",
  factory: (require) => {
    const React = require("react")
    const { useCallback, useEffect, useMemo, useState } = React
    const h = React.createElement

    const API = "/dsh-delta-chat/api"
    let CLIENT_CTX = null
    const SHIPPED_MODELS = [{ id: "deepseek-account", name: "DeepSeek", models: [{ id: "deepseek-flash", name: "DeepSeek v4.1 flash", reasoning: { defaultEffort: "high", efforts: [{ id: "high", name: "High" }, { id: "medium", name: "Medium" }, { id: "low", name: "Low" }] } }] }]

    const TEXTS = {
      "zh-CN": {
        title: "Delta Chat",
        intro: "大肥鱼（Delta Chat 机器人）的设置。修改保存后会立即生效；提示词改完下一条消息就用新的。",
        basic: "基本信息",
        name: "昵称",
        owner: "主人",
        ownerFp: "主人公钥指纹（40 位十六进制；留空=未绑定。换地址、换设备都认这把钥匙）",
        fillFp: "保存",
        proactive: "自己的时间（每 N 分钟醒来一次：自己干活/搭话/什么都不干）",
        autoResume: "DSH 重启后自动恢复运行",
        pacing: "聊天节奏与记忆",
        debounce: "收消息后等多久再回（毫秒）",
        poll: "轮询新消息间隔（毫秒）",
        careEvery: "每个会话的唤醒间隔（分钟）",
        wakeMin: "最快多久醒一次（分钟）",
        tidy: "整理插件会话",
        tidyHint: "把插件产生的临时会话（标题、翻译、判断、旧聊天子智能体）收进归档，从“未分组”里清掉。正在用的会话不会被碰。",
        tidyRunning: "整理中…",
        memoryChars: "长期记忆上限（字）",
        transcript: "原文保留条数",
        sessionTurns: "子智能体用满多少轮后换新会话（0=不换；负数=它自己判断话题无关时提前换，满 |值| 轮必换）",
        seenPing: "每隔多少秒刷新一次「已读」状态（0=关闭）",
        continueText: "模型空转时发送给它的催促语",
        continueRetries: "最多催几次（不计入换会话的轮数）",
        timeout: "子智能体单次超时（秒）",
        timeoutExt: "超时后最多续跑几次（每次再加同样的时长）",
        toolsDir: "共享工具目录（只读可跑；留空 = 数据目录/tools）",
        stability: "稳定性",
        memoryTitle: "记忆",
        memShortSize: "短期记忆条数",
        memMidSize: "中期记忆条数",
        memLongSize: "长期记忆条数",
        memPromoteShort: "升到中期的权重",
        memPromoteMid: "升到长期的权重",
        memDemoteShort: "跌回遗忘的权重",
        memDemoteMid: "中期降级的权重",
        memDemoteLong: "长期降级的权重",
        memBudget: "每次塞进提示词的记忆字数",
        memHint: "权重=被用到的次数累积，闲置会慢慢掉；掉到底就忘掉，装满了最弱的先走。",
        modelTitle: "聊天会话用的模型",
        utilTitle: "插件自己判断用的模型",
        utilHint: "记忆压缩、提示词翻译、话题判断这类内部调用走这个模型；留空就跟聊天会话一致。",
        utilFollow: "跟聊天会话一致",
        model: "模型（和对话框右下角的选择同步）",
        effort: "推理等级",
        effortDefault: "默认（模型自己定）",
        service: "服务",
        serviceOn: "运行中，点击停止",
        serviceOff: "已停止，点击启动",
        modelFailed: "切换模型失败",
        retryEvery: "异常关闭重试间隔（分钟）",
        retryMax: "最多重试次数",
        persona: "风格提示词（persona.md）",
        save: "保存设置",
        savePersona: "保存提示词",
        limits: "硬性限制（limits.md）",
        saveLimits: "保存限制",
        translate: "重新翻译 persona.md",
        translateRunning: "翻译中…",
        translateFresh: "英文缓存是最新的",
        translateStale: "提示词改过了，英文缓存还是旧的",
        translateMissing: "还没有英文缓存，首次用到时会自动生成",
        translateError: "上次翻译失败：",
        saved: "已保存",
        saving: "保存中…",
        loading: "读取中…",
        running: "运行中",
        stopped: "未运行",
        account: "账号",
        file: "配置文件",
        promptFile: "提示词文件",
        failed: "保存失败",
        status: "状态（和 delta_chat_status 一样）",
      },
      "en-US": {
        title: "Delta Chat",
        intro: "Settings for the Delta Chat bot. Changes apply immediately; prompt edits are used from the next message.",
        basic: "Basics",
        name: "Display name",
        owner: "Owner",
        ownerFp: "Owner key fingerprint (40 hex; empty = unbound; survives address and device changes)",
        fillFp: "Save",
        proactive: "Proactive check-ins",
        autoResume: "Resume automatically after DSH restarts",
        pacing: "Pacing and memory",
        debounce: "Reply debounce (ms)",
        poll: "Poll interval (ms)",
        careEvery: "Wake-up interval per chat (minutes)",
        wakeMin: "Fastest wake-up (minutes)",
        tidy: "Tidy plugin sessions",
        tidyHint: "Archive the throwaway sessions the plugin creates (titles, translation, topic checks, old chat subagents) so they leave \"Ungrouped\". Sessions still in use are skipped.",
        tidyRunning: "Tidying…",
        memoryChars: "Long-term memory cap (chars)",
        transcript: "Verbatim messages kept",
        sessionTurns: "Replies per agent before a fresh session (0 = never; negative = rotate early when the topic changes, always at |value|)",
        seenPing: "Refresh the seen status every N seconds (0 = off)",
        continueText: "Nudge text sent when the model stalls",
        continueRetries: "Max nudges (not counted toward session rotation)",
        timeout: "Timeout per agent run (seconds)",
        timeoutExt: "Extra runs allowed after a timeout (each adds the same time)",
        toolsDir: "Shared tools folder (read-only, runnable; empty = dataDir/tools)",
        stability: "Stability",
        memoryTitle: "Memory",
        memShortSize: "Short-term items",
        memMidSize: "Mid-term items",
        memLongSize: "Long-term items",
        memPromoteShort: "Weight to enter mid-term",
        memPromoteMid: "Weight to enter long-term",
        memDemoteShort: "Weight to be forgotten",
        memDemoteMid: "Weight to fall back to short",
        memDemoteLong: "Weight to fall back to mid",
        memBudget: "Memory chars in each prompt",
        memHint: "Weight grows when a memory is used again and fades when idle; at zero it is forgotten, and when a store is full the weakest item leaves first.",
        modelTitle: "Model for chat sessions",
        utilTitle: "Model for the plugin's own judgement",
        utilHint: "Memory compression, prompt translation, topic checks and similar internal calls use this model; leave empty to follow the chat model.",
        utilFollow: "Same as chat sessions",
        model: "Model (synced with the picker at the bottom-right of the chat)",
        effort: "Reasoning effort",
        effortDefault: "Default",
        service: "Service",
        serviceOn: "Running — click to stop",
        serviceOff: "Stopped — click to start",
        modelFailed: "Could not switch model",
        retryEvery: "Retry interval after a crash (minutes)",
        retryMax: "Max retries",
        persona: "Style prompt (persona.md)",
        save: "Save settings",
        savePersona: "Save prompt",
        limits: "Hard limits (limits.md)",
        saveLimits: "Save limits",
        translate: "Re-translate persona.md",
        translateRunning: "Translating…",
        translateFresh: "English cache is up to date",
        translateStale: "Persona changed — English cache is stale",
        translateMissing: "No English cache yet; it is generated on first use",
        translateError: "Last translation failed: ",
        saved: "Saved",
        saving: "Saving…",
        loading: "Loading…",
        running: "Running",
        stopped: "Stopped",
        account: "Account",
        file: "Config file",
        promptFile: "Prompt file",
        failed: "Save failed",
        status: "Status (same as delta_chat_status)",
      },
    }

    /** Read a JSON response, keeping the HTTP status when the body is empty. */
    async function readJson(res) {
      const text = await res.text()
      if (!text) throw new Error(`HTTP ${res.status}（空响应）`)
      try {
        return JSON.parse(text)
      } catch {
        throw new Error(`HTTP ${res.status}：${text.slice(0, 200)}`)
      }
    }

    function useTexts() {
      const [lang, setLang] = useState("zh-CN")
      useEffect(() => {
        const pick = () => {
          const value = String((typeof navigator !== "undefined" && navigator.language) || "zh-CN")
          setLang(value.toLowerCase().startsWith("en") ? "en-US" : "zh-CN")
        }
        pick()
      }, [])
      return useMemo(() => ({ ...TEXTS["zh-CN"], ...(TEXTS[lang] || {}) }), [lang])
    }

    function section(title) {
      return h("div", { className: "dc-section" }, title)
    }

    function row(label, control, inline = false) {
      return h("label", {
        style: inline
          ? { display: "flex", alignItems: "center", gap: 10, marginBottom: 14, justifyContent: "space-between" }
          : { display: "flex", flexDirection: "column", gap: 6, marginBottom: 14 },
      },
        h("span", { className: "dc-label" }, label),
        control)
    }


    const BUTTON_CSS = `
.dc-section {
  margin: 22px 0 10px;
  padding: 2px 0 2px 10px;
  font-weight: 650;
  font-size: 13px;
  border-left: 3px solid var(--dsw-alias-brand-primary, #6b8afd);
}
.dc-settings {
  font-family: var(--dsw-font-family, inherit);
  color: var(--dsw-alias-label-primary, inherit);
}
.dc-settings .dc-btn {
  padding: 7px 16px;
  border-radius: var(--dsw-radius-md, 10px);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35));
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit;
  font-size: var(--dsw-font-xs-13, 13px);
  font-weight: 600;
  cursor: pointer;
  transition: background .15s ease, border-color .15s ease, color .15s ease, box-shadow .15s ease;
}
.dc-settings .dc-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12));
  border-color: var(--dsw-alias-border-l3, rgba(127,127,127,0.45));
}
.dc-settings .dc-btn:disabled { opacity: 0.55; cursor: default; }
.dc-settings .dc-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 var(--dsw-focus-ring-width, 3px) var(--dsw-focus-ring-color, rgba(54,197,240,0.25));
}
.dc-settings .dc-btn-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, linear-gradient(135deg, #2f80ed, #36c5f0));
  color: var(--dsw-alias-label-primary-foreground, #fff);
}
.dc-settings .dc-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, #2f80ed));
  border-color: transparent;
}
.dc-settings .dc-input {
  padding: 8px 12px;
  border-radius: var(--dsw-radius-md, 10px);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.28));
  background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.055));
  color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit;
  font-size: var(--dsw-font-xs-13, 13px);
  width: 100%;
  box-sizing: border-box;
  outline: none;
  transition: border-color .15s ease, box-shadow .15s ease, background .15s ease;
}
.dc-settings .dc-input:hover { border-color: var(--dsw-alias-border-l3, rgba(127,127,127,0.45)); }
.dc-settings .dc-input:focus {
  border-color: var(--dsw-alias-brand-primary, #36c5f0);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.055)));
  box-shadow: 0 0 0 var(--dsw-focus-ring-width, 3px) var(--dsw-focus-ring-color, rgba(54,197,240,0.18));
}
.dc-settings .dc-input::placeholder { color: var(--dsw-alias-label-tertiary, inherit); }
.dc-settings .dc-textarea {
  padding: 12px 14px;
  line-height: 1.6;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  resize: vertical;
}
.dc-settings .dc-select {
  appearance: none;
  -webkit-appearance: none;
  padding-right: 34px;
  background-image: linear-gradient(45deg, transparent 50%, currentColor 50%),
    linear-gradient(135deg, currentColor 50%, transparent 50%);
  background-position: calc(100% - 18px) calc(50% + 2px), calc(100% - 13px) calc(50% + 2px);
  background-size: 5px 5px, 5px 5px;
  background-repeat: no-repeat;
  cursor: pointer;
}
.dc-settings .dc-select option, .dc-settings .dc-select optgroup {
  background: var(--dsw-alias-bg-layer-2, #1b1d21);
  color: var(--dsw-alias-label-primary, #e8eaed);
}
.dc-settings .dc-switch {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  width: 42px;
  height: 24px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35));
  background: var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.2));
  cursor: pointer;
  transition: background .18s ease, border-color .18s ease;
  flex: none;
  margin: 0;
}
.dc-settings .dc-switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--dsw-alias-switch-thumb, #fff);
  box-shadow: 0 1px 3px rgba(0,0,0,0.35);
  transition: transform .18s ease;
}
.dc-settings .dc-switch:checked {
  background: var(--dsw-alias-brand-primary, linear-gradient(135deg, #2f80ed, #36c5f0));
  border-color: transparent;
}
.dc-settings .dc-switch:checked::after { transform: translateX(18px); }
.dc-settings .dc-switch:focus-visible {
  outline: none;
  box-shadow: 0 0 0 var(--dsw-focus-ring-width, 3px) var(--dsw-focus-ring-color, rgba(54,197,240,0.25));
}
.dc-settings .dc-label { font-size: 12px; color: var(--dsw-alias-label-secondary, inherit); }
.dc-settings .dc-hint { font-size: 11px; color: var(--dsw-alias-label-tertiary, inherit); }
.dc-settings .dc-msg { font-size: 12px; color: var(--dsw-alias-label-secondary, inherit); }
.dc-settings .dc-msg-error { color: var(--dsw-alias-state-error-primary, #e05252); }
`

    /** The owner field mirrors the real binding in state.json, not a config file. */
    function withOwner(data) {
      return { ...(data?.snapshot?.effective || {}), ownerAddr: data?.ownerAddr || "", ownerFingerprint: data?.ownerFingerprint || "" }
    }

    function Section() {
      const t = useTexts()
      const [state, setState] = useState(null)
      const [draft, setDraft] = useState({})
      const [persona, setPersona] = useState("")
      const [personaEn, setPersonaEn] = useState(null)
      const [tidyResult, setTidyResult] = useState("")
      const [limits, setLimits] = useState("")
      const [busy, setBusy] = useState("")
      const [message, setMessage] = useState("")

      // The compositor's bottom-right picker and this card share the same
      // catalog: the card polls the Host so a pick in the chat shows up here.
      const [models, setModels] = useState(null)
      const [modelMsg, setModelMsg] = useState("")
      const clientCtx = CLIENT_CTX
      const sessionId = useMemo(() => {
        try {
          const ws = clientCtx?.uiWorkspace || clientCtx?.get?.("uiWorkspace")
          return ws?.selection?.getSnapshot?.()?.sessionId || ""
        } catch { return "" }
      }, [clientCtx])
      const directory = useMemo(() => {
        try {
          if (!sessionId) return null
          const dirs = clientCtx?.modelDirectories || clientCtx?.get?.("modelDirectories")
          return dirs?.directoryFor?.(sessionId) || null
        } catch { return null }
      }, [clientCtx, sessionId])

      const catalog = state?.catalog
      const groups = (Array.isArray(catalog?.groups) && catalog.groups.length ? catalog.groups : SHIPPED_MODELS)
      const current = models?.current || state?.model || { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "high" }
      const currentGroup = groups.find((g) => g.id === current?.provider)
      const currentModel = (currentGroup?.models || []).find((m) => m.id === current?.model)
      const efforts = currentModel?.reasoning?.efforts || []
      const modelKey = current ? `${current.provider}\u0000${current.model}` : ""
      const effortValue = current?.reasoningEffort || ""
      const utility = state?.utility || null
      const utilityKey = utility ? `${utility.provider}\u0000${utility.model}` : ""
      const utilityGroup = groups.find((g) => g.id === utility?.provider)
      const utilityModel = (utilityGroup?.models || []).find((m) => m.id === utility?.model)
      const utilityEfforts = utilityModel?.reasoning?.efforts || []
      const utilityEffort = utility?.reasoningEffort || ""

      /** Re-read the Host catalog + selection so the card follows the chat picker. */
      const refreshModel = useCallback(async () => {
        try {
          const res = await fetch(API, { cache: "no-store" })
          const data = await readJson(res)
          if (!data.ok) return
          setState((prev) => (prev ? { ...prev, model: data.model, catalog: data.catalog, running: data.running } : prev))
        } catch {}
      }, [])

      useEffect(() => {
        if (!directory) return undefined
        const timer = setInterval(() => {
          try { setModels(directory.store.getSnapshot()) } catch {}
        }, 1000)
        try { setModels(directory.store.getSnapshot()) } catch {}
        return () => clearInterval(timer)
      }, [directory])

      useEffect(() => {
        if (directory) return undefined
        const timer = setInterval(refreshModel, 2000)
        return () => clearInterval(timer)
      }, [directory, refreshModel])

      const applyModel = async (selection) => {
        if (directory) {
          try {
            const res = await directory.select(selection)
            if (res && res.ok === false) throw (res.error || new Error("select failed"))
            return
          } catch (error) {
            if (!/session\/writer-held/.test(String(error?.message || error))) throw error
          }
        }
        const res = await fetch(API, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: selection }),
        })
        const data = await readJson(res)
        if (!data.ok) throw new Error(data.error || "failed")
        setState((prev) => ({ ...(prev || {}), model: data.model, catalog: data.catalog || prev?.catalog, running: data.running }))
      }

      const pickModel = async (event) => {
        const value = event.target.value
        if (!value) return
        const [provider, model] = value.split("\u0000")
        const group = groups.find((g) => g.id === provider)
        const picked = (group?.models || []).find((m) => m.id === model)
        const effort = picked?.reasoning?.defaultEffort
        try {
          await applyModel({ provider, model, ...(effort ? { reasoningEffort: effort } : {}) })
          setModelMsg("")
        } catch (error) {
          setModelMsg(`${t.modelFailed}：${error?.message || error}`)
        }
      }

      const pickEffort = async (event) => {
        const effort = event.target.value
        if (!current) return
        try {
          await applyModel({ provider: current.provider, model: current.model, ...(effort ? { reasoningEffort: effort } : {}) })
          setModelMsg("")
        } catch (error) {
          setModelMsg(`${t.modelFailed}：${error?.message || error}`)
        }
      }

      const applyUtility = async (selection) => {
        const res = await fetch(API, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ utility: selection }),
        })
        const data = await readJson(res)
        if (!data.ok) throw new Error(data.error || "failed")
        setState((prev) => ({ ...(prev || {}), utility: data.utility, catalog: data.catalog || prev?.catalog }))
      }

      const pickUtilityModel = async (event) => {
        const value = event.target.value
        if (!value) {
          try { await applyUtility({ provider: "", model: "", reasoningEffort: "" }); setModelMsg("") } catch (error) { setModelMsg(`${t.modelFailed}：${error?.message || error}`) }
          return
        }
        const [provider, model] = value.split("\u0000")
        const group = groups.find((g) => g.id === provider)
        const picked = (group?.models || []).find((m) => m.id === model)
        const effort = picked?.reasoning?.defaultEffort
        try {
          await applyUtility({ provider, model, ...(effort ? { reasoningEffort: effort } : {}) })
          setModelMsg("")
        } catch (error) {
          setModelMsg(`${t.modelFailed}：${error?.message || error}`)
        }
      }

      const pickUtilityEffort = async (event) => {
        if (!utility) return
        try {
          await applyUtility({ provider: utility.provider, model: utility.model, reasoningEffort: event.target.value })
          setModelMsg("")
        } catch (error) {
          setModelMsg(`${t.modelFailed}：${error?.message || error}`)
        }
      }

      const toggleService = async () => {
        setBusy("service")
        try {
          const res = await fetch(API, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: state.running ? "stop" : "start" }),
          })
          const data = await readJson(res)
          if (!data.ok) throw new Error(data.error || "failed")
          setState({ ...state, ...data })
          setMessage(data.running ? "已启动" : "已停止")
        } catch (error) {
          setMessage(`${t.failed}：${error?.message || error}`)
        } finally {
          setBusy("")
        }
      }

      const load = useCallback(async () => {
        setBusy("load")
        try {
          const res = await fetch(API, { cache: "no-store" })
          const data = await readJson(res)
          if (!data.ok) throw new Error(data.error || "load failed")
          setState(data)
          setDraft(withOwner(data))
          setPersona(data.snapshot.persona || "")
          setPersonaEn(data.personaEnglish || null)
          setLimits(data.snapshot.limits || "")
          setMessage("")
        } catch (error) {
          setMessage(`${t.failed}：${error.message || error}`)
        } finally {
          setBusy("")
        }
      }, [t])

      useEffect(() => { load() }, [load])

      const set = (key) => (event) => {
        const target = event.target
        const value = target.type === "checkbox" ? target.checked : target.value
        setDraft((prev) => ({ ...prev, [key]: value }))
      }

      const saveConfig = async () => {
        setBusy("config")
        try {
          let res = await fetch(API, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ config: draft }),
          })
          if (res.status === 404 || res.status === 405 || res.status === 401 || res.status === 403) {
            // Proxies in front of the GUI may only pass GET to plugin routes.
            res = await fetch(`${API}?saveConfig=${encodeURIComponent(JSON.stringify(draft))}`, { cache: "no-store" })
          }
          const data = await readJson(res)
          if (!data.ok) throw new Error(data.error || "save failed")
          setState({ ...state, ...data })
          setDraft(withOwner(data))
          setPersona(data.snapshot.persona || "")
          setLimits(data.snapshot.limits || "")
          setMessage(t.saved)
        } catch (error) {
          setMessage(`${t.failed}：${error.message || error}`)
        } finally {
          setBusy("")
        }
      }

      const fillFingerprint = async () => {
        const raw = String(draft.ownerFingerprint || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase()
        if (!/^[0-9A-F]{40}$/.test(raw)) {
          setMessage("指纹应为 40 位十六进制")
          return
        }
        setBusy("ownerFp")
        try {
          const res = await fetch(API, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ownerFingerprint: raw }),
          })
          const data = await readJson(res)
          if (!data.ok) throw new Error(data.error || "save failed")
          setState({ ...state, ...data })
          setDraft(withOwner(data))
          setMessage(t.saved)
        } catch (error) {
          setMessage(`${t.failed}：${error.message || error}`)
        } finally {
          setBusy("")
        }
      }

      const saveLimitsDraft = async () => {
        setBusy("limits")
        try {
          let res = await fetch(API, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ limits }),
          })
          if (res.status === 404 || res.status === 405 || res.status === 401 || res.status === 403) {
            res = await fetch(`${API}?saveLimits=${encodeURIComponent(limits)}`, { cache: "no-store" })
          }
          const data = await readJson(res)
          if (!data.ok) throw new Error(data.error || "save failed")
          setState({ ...state, ...data })
          setMessage(t.saved)
        } catch (error) {
          setMessage(`${t.failed}：${error.message || error}`)
        } finally {
          setBusy("")
        }
      }

      // While a translation runs, poll until it finishes so the label flips.
      useEffect(() => {
        if (!personaEn?.translating) return undefined
        const timer = setInterval(async () => {
          try {
            const res = await fetch(API + "?statusOnly=1", { cache: "no-store" })
            const data = await readJson(res)
            if (data?.personaEnglish) setPersonaEn(data.personaEnglish)
          } catch {}
        }, 3000)
        return () => clearInterval(timer)
      }, [personaEn?.translating])

      const retranslate = async () => {
        setBusy("translate")
        setError("")
        try {
          const res = await fetch(API, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "translatePersona", force: true }),
          })
          const data = await readJson(res)
          if (data?.personaEnglish) setPersonaEn(data.personaEnglish)
          if (!data?.ok) throw new Error(data?.error || `HTTP ${res.status}`)
        } catch (error) {
          setError(String(error?.message || error))
        } finally {
          setBusy("")
        }
      }

      const tidySessions = async () => {
        setBusy("tidy")
        setError("")
        try {
          const res = await fetch(API, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "archiveSessions" }),
          })
          const data = await readJson(res)
          if (!data?.ok) throw new Error(data?.error || `HTTP ${res.status}`)
          setTidyResult(data.text || "")
        } catch (error) {
          setError(String(error?.message || error))
        } finally {
          setBusy("")
        }
      }

      const savePrompt = async () => {
        setBusy("persona")
        try {
          let res = await fetch(API, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ persona }),
          })
          if (res.status === 404 || res.status === 405 || res.status === 401 || res.status === 403) {
            res = await fetch(`${API}?savePersona=${encodeURIComponent(persona)}`, { cache: "no-store" })
          }
          const data = await readJson(res)
          if (!data.ok) throw new Error(data.error || "save failed")
          setState({ ...state, ...data })
          setMessage(t.saved)
        } catch (error) {
          setMessage(`${t.failed}：${error.message || error}`)
        } finally {
          setBusy("")
        }
      }

      if (!state) {
        return h("div", { style: { padding: 16, fontSize: 13, opacity: 0.7 } },
          busy === "load" ? t.loading : (message || t.loading),
          h("button", {
            type: "button",
            onClick: load,
            className: "dc-btn", style: { marginLeft: 10 },
          }, "重新读取"))
      }

      const num = (key) => h("input", {
        className: "dc-input",
        type: "number",
        value: draft[key] ?? "",
        onChange: set(key),
      })
      const text = (key) => h("input", {
        className: "dc-input",
        type: "text",
        value: draft[key] ?? "",
        onChange: set(key),
      })
      const bool = (key) => h("input", {
        className: "dc-switch",
        type: "checkbox",
        checked: Boolean(draft[key]),
        onChange: set(key),
      })

      return h("div", { className: "dc-settings", style: { padding: "16px 4px", fontSize: 13, maxWidth: 720 } },
        h("style", null, BUTTON_CSS),
        h("div", { style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 8 } },
          h("strong", { style: { fontSize: 16 } }, t.title),
          h("span", {
            style: {
              fontSize: 11,
              padding: "1px 8px",
              borderRadius: 999,
              background: state.running ? "rgba(46,160,67,0.18)" : "rgba(127,127,127,0.18)",
            },
          }, state.running ? t.running : t.stopped)),
        h("details", { style: { margin: "10px 0 14px", border: "1px solid rgba(127,127,127,0.25)", borderRadius: 8, padding: "8px 12px" } },
          h("summary", { style: { cursor: "pointer", fontWeight: 600 } }, t.status),
          h("pre", {
            style: {
              margin: "10px 0 2px",
              whiteSpace: "pre-wrap",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              fontSize: 12,
              lineHeight: 1.6,
              opacity: 0.9,
            },
          }, state.status || "—")),

        h("p", { style: { opacity: 0.7, marginBottom: 16, lineHeight: 1.6 } }, t.intro),

        h("div", { style: { marginBottom: 6, fontWeight: 600 } }, t.basic),
        row(t.name, text("displayName")),
        row(t.ownerFp, h("div", { style: { display: "flex", gap: 8, alignItems: "center" } },
          text("ownerFingerprint"),
          h("button", { className: "dc-btn", type: "button", disabled: busy === "ownerFp", onClick: () => fillFingerprint() }, busy === "ownerFp" ? "…" : t.fillFp),
        )),
        h("p", { className: "dc-hint" }, "地址只是别名：绑了指纹之后，对方换中继地址也还是主人。指纹可在聊天里发 /friends 查看。"),
        h("div", { style: { display: "flex", gap: 10, alignItems: "center", margin: "2px 0 6px" } },
          h("button", {
            type: "button",
            className: "dc-btn",
            onClick: tidySessions,
            disabled: busy === "tidy",
          }, busy === "tidy" ? t.tidyRunning : t.tidy),
          h("span", { className: "dc-hint" }, tidyResult)),
        h("div", { className: "dc-hint", style: { marginBottom: 14 } }, t.tidyHint),
        row(t.proactive, bool("proactive"), true),
        row(t.autoResume, bool("autoResume"), true),

        section(t.pacing),
        row(t.debounce, num("replyDebounceMs")),
        row(t.poll, num("pollIntervalMs")),
        row(t.careEvery, num("wakeEveryMinutes")),
        row(t.wakeMin, num("wakeMinMinutes")),
        row(t.sessionTurns, num("sessionTurns")),
        row(t.seenPing, num("seenPingSeconds")),
        row(t.continueText, text("continueText")),
        row(t.continueRetries, num("continueRetries")),
        row(t.timeout, num("agentTimeoutSeconds")),
        row(t.timeoutExt, num("timeoutExtensions")),
        row(t.toolsDir, text("friendToolsDir")),

        section(t.memoryTitle),
        row(t.memoryChars, num("memoryChars")),
        row(t.transcript, num("transcriptLimit")),
        row(t.memShortSize, num("memShortSize")),
        row(t.memMidSize, num("memMidSize")),
        row(t.memLongSize, num("memLongSize")),
        row(t.memPromoteShort, num("memPromoteShort")),
        row(t.memPromoteMid, num("memPromoteMid")),
        row(t.memDemoteShort, num("memDemoteShort")),
        row(t.memDemoteMid, num("memDemoteMid")),
        row(t.memDemoteLong, num("memDemoteLong")),
        row(t.memBudget, num("memBudget")),
        h("div", { className: "dc-hint" }, t.memHint),

        section(t.stability),
        row(t.retryEvery, num("retryEveryMinutes")),
        row(t.retryMax, num("retryMax")),

        h("div", { style: { display: "flex", gap: 10, alignItems: "center", marginBottom: 18 } },
          h("button", {
            type: "button",
            className: "dc-btn dc-btn-primary",
            onClick: saveConfig,
            disabled: busy === "config",
          }, busy === "config" ? t.saving : t.save),
          message ? h("span", { className: message.startsWith(t.failed) ? "dc-msg dc-msg-error" : "dc-msg" }, message) : null),

        section(t.modelTitle),
        h("div", { style: { display: "flex", gap: 10, alignItems: "center", marginBottom: 12, flexWrap: "wrap" } },
          h("button", {
            type: "button",
            className: state.running ? "dc-btn" : "dc-btn dc-btn-primary",
            onClick: toggleService,
            disabled: busy === "service",
          }, busy === "service" ? t.saving : (state.running ? `● ${t.serviceOn}` : `○ ${t.serviceOff}`))),
        row(t.model, h("select", {
          className: "dc-input dc-select",
          value: modelKey,
          onChange: pickModel,

        },
          !modelKey ? h("option", { value: "" }, "—") : null,
          groups.map((group) => h("optgroup", { key: group.id, label: group.name || group.id },
            (group.models || []).map((model) => h("option", {
              key: `${group.id}\u0000${model.id}`,
              value: `${group.id}\u0000${model.id}`,
            }, model.name || model.id)))))),
        row(t.effort, h("select", {
          className: "dc-input dc-select",
          value: effortValue,
          onChange: pickEffort,

        },
          [
            h("option", { key: "__default", value: "" }, t.effortDefault),
            ...efforts.map((effort) => h("option", { key: effort.id, value: effort.id }, effort.name || effort.id)),
          ])),
        modelMsg ? h("div", { className: "dc-msg dc-msg-error" }, modelMsg) : null,

        section(t.utilTitle),
        row(t.model, h("select", {
          className: "dc-input dc-select",
          value: utilityKey,
          onChange: pickUtilityModel,
        },
          h("option", { value: "" }, t.utilFollow),
          groups.map((group) => h("optgroup", { key: group.id, label: group.name || group.id },
            (group.models || []).map((model) => h("option", {
              key: `${group.id}\u0000${model.id}`,
              value: `${group.id}\u0000${model.id}`,
            }, model.name || model.id)))))),
        row(t.effort, h("select", {
          className: "dc-input dc-select",
          value: utilityEffort,
          onChange: pickUtilityEffort,
          disabled: !utility,
        },
          [
            h("option", { key: "__default", value: "" }, t.effortDefault),
            ...utilityEfforts.map((effort) => h("option", { key: effort.id, value: effort.id }, effort.name || effort.id)),
          ])),
        h("div", { className: "dc-hint" }, t.utilHint),

        section(t.limits),
        h("textarea", {
          className: "dc-input dc-textarea",
          value: limits,
          onChange: (event) => setLimits(event.target.value),
          spellCheck: false,
          style: { minHeight: 96 },
        }),
        h("div", { style: { display: "flex", gap: 10, alignItems: "center", margin: "10px 0 18px" } },
          h("button", {
            type: "button",
            className: "dc-btn dc-btn-primary",
            onClick: saveLimitsDraft,
            disabled: busy === "limits",
          }, busy === "limits" ? t.saving : t.saveLimits)),

        section(t.persona),
        h("textarea", {
          className: "dc-input dc-textarea",
          value: persona,
          onChange: (event) => setPersona(event.target.value),
          spellCheck: false,
          style: { minHeight: 240 },
        }),
        h("div", { style: { display: "flex", gap: 10, alignItems: "center", margin: "10px 0 18px" } },
          h("button", {
            type: "button",
            className: "dc-btn dc-btn-primary",
            onClick: savePrompt,
            disabled: busy === "persona",
          }, busy === "persona" ? t.saving : t.savePersona),
          h("button", {
            type: "button",
            className: "dc-btn",
            onClick: retranslate,
            disabled: busy === "translate" || personaEn?.translating,
          }, busy === "translate" || personaEn?.translating ? t.translateRunning : t.translate)),
        h("div", { className: "dc-hint", style: { margin: "-6px 0 18px" } },
          personaEn?.translating
            ? t.translateRunning
            : personaEn?.error
              ? `${t.translateError}${personaEn.error}`
              : personaEn?.needsEnglish
                ? (personaEn.updatedAt ? t.translateStale : t.translateMissing)
                : t.translateFresh),

        h("div", { className: "dc-hint", style: { lineHeight: 1.7 } },
          h("div", null, `${t.account}: ${state.addr || "—"}`),
          h("div", null, `${t.file}: ${state.configFile || state.snapshot.paths.config}`),
          h("div", null, `${t.promptFile}: ${state.snapshot.paths.persona}`),
          h("div", null, `${t.limits}: ${state.snapshot.paths.limits}`)))
    }

    /** Register the settings page once the settings shell declares its slot. */
    function apply(ctx) {
      CLIENT_CTX = ctx
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: "delta-chat",
        order: 40,
        label: () => "Delta Chat",
      }, Section))
    }

    const inject = ["slots"]

    return { apply, inject }
  },
})
