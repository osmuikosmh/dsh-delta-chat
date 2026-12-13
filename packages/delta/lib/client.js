window.__ModuleLoader__.load({
  id: "dsh-ouk-delta-chat",
  factory: (require) => {
    const React = require("react")
    const { useCallback, useEffect, useState } = React
    const h = React.createElement
    const API = "/dsh-ouk-delta/api"

    const UI = (() => {
      try { return require("@deepseek-ai/dsh-client-ui-primitives") } catch { return null }
    })()
    const Button = (props) => (UI?.Button ? h(UI.Button, props) : h("button", { type: "button", ...props }))
    const TextField = (props) => (UI?.Input ? h(UI.Input, props) : h("input", props))

    const T = {
      title: "Delta Chat 适配器",
      intro: "这个卡片只管传输：账号、连接、邀请链接。人和记忆都在 Ouk core 卡片里。",
      state: "状态",
      running: "运行中",
      stopped: "已停止",
      addr: "地址",
      account: "accountId",
      invite: "邀请链接",
      none: "（还没有账号，点“重启”会申请一个）",
      busy: "处理中…",
      copy: "复制",
      copied: "已复制",
      dataDir: "数据目录",
      relay: "中转站地址",
    }

    const css = {
      wrap: { display: "flex", flexDirection: "column", gap: 14, height: "100%", minHeight: 0, overflowY: "auto", paddingRight: 6 },
      intro: { color: "var(--dsw-alias-label-tertiary)", fontSize: 13, lineHeight: 1.6 },
      card: { border: "1px solid var(--dsw-alias-border-l1)", borderRadius: 12, padding: 14, display: "flex", flexDirection: "column", gap: 8 },
      row: { display: "flex", justifyContent: "space-between", gap: 12, padding: "6px 0", borderBottom: "1px dashed var(--dsw-alias-border-l1)" },
      label: { fontSize: 12, color: "var(--dsw-alias-label-tertiary)" },
      value: { fontSize: 14, color: "var(--dsw-alias-label-primary)", wordBreak: "break-all" },
      actions: { display: "flex", gap: 8 },
      btn: { border: "1px solid var(--dsw-alias-border-l2)", background: "transparent", color: "inherit", padding: "6px 14px", borderRadius: 8, cursor: "pointer", fontSize: 13 },
      muted: { color: "var(--dsw-alias-label-tertiary)", fontSize: 12 },
      input: { width: 140, textAlign: "right", borderRadius: 8, border: "1px solid var(--dsw-alias-border-l1)", background: "transparent", color: "inherit", padding: "4px 8px", fontSize: 13 },
    }

    async function call(action) {
      const response = await fetch(API, {
        method: action ? "POST" : "GET",
        headers: { "Content-Type": "application/json" },
        body: action ? JSON.stringify({ action }) : undefined,
      })
      return response.json()
    }

    function Section() {
      const [state, setState] = useState(null)
      const [error, setError] = useState("")
      const [busy, setBusy] = useState("")
      const [copied, setCopied] = useState(false)
      const [draft, setDraft] = useState({})

      const load = useCallback(async () => {
        try {
          const data = await call()
          if (!data.ok) throw new Error(data.error || "读取失败")
          setState(data)
          setDraft(data.settings || {})
          setError("")
        } catch (err) {
          setError(String(err?.message || err))
        }
      }, [])

      useEffect(() => { load() }, [load])
      // The core pushes adapter state changes; re-read this card's own view of
      // the adapter when that happens instead of showing a stale 已停止.
      useEffect(() => {
        let source = null
        let timer = null
        const refresh = () => { clearTimeout(timer); timer = setTimeout(() => { load() }, 250) }
        try {
          source = new EventSource("/dsh-ouk/api?stream=1")
          source.addEventListener("change", refresh)
        } catch {}
        const poll = setInterval(() => load(), 20_000)
        return () => {
          clearTimeout(timer)
          clearInterval(poll)
          try { source?.close() } catch {}
        }
      }, [load])

      const run = async (action) => {
        setBusy(action)
        try {
          const data = await call(action)
          if (!data.ok) throw new Error(data.error || "操作失败")
          setState(data)
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const saveSettings = async () => {
        setBusy("settings")
        try {
          const data = await call("saveSettings", { values: draft })
          if (!data.ok) throw new Error(data.error || "保存失败")
          setState(data.state)
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const copy = async () => {
        if (!state?.invite) return
        try {
          await navigator.clipboard.writeText(state.invite)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {}
      }

      if (error) return h("div", { style: { color: "var(--dsw-alias-state-error-primary)" } }, error)

      return h("div", { style: css.wrap },
        h("div", null,
          h("div", { style: { fontSize: 16, fontWeight: 500 } }, T.title),
          h("div", { style: css.intro }, T.intro)),
        h("div", { style: css.card },
          h("div", { style: css.row }, h("span", { style: css.label }, T.state), h("span", { style: css.value }, state ? (state.running ? T.running : T.stopped) : "…")),
          h("div", { style: css.row }, h("span", { style: css.label }, T.addr), h("span", { style: css.value }, state?.addr || "—")),
          h("div", { style: css.row }, h("span", { style: css.label }, T.account), h("span", { style: css.value }, String(state?.accountId ?? "—"))),
          h("div", { style: { ...css.row, borderBottom: "none" } }, h("span", { style: css.label }, T.dataDir), h("span", { style: css.value }, state?.dataDir || "—"))),
        h("div", { style: css.card },
          h("div", { style: css.label }, T.relay),
          (state?.transports || []).length
            ? h("div", { style: css.value }, state.transports.map((item) => `${item.current ? "▶ " : ""}${item.addr}`).join("\n"))
            : h("div", { style: css.muted }, "—"),
          h("div", { style: css.label }, T.invite),
          h("div", { style: css.value }, state?.invite || T.none),
          state?.invite ? h(Button, { variant: "outline", size: "sm", onClick: copy }, copied ? T.copied : T.copy) : null),
        h("div", { style: css.card },
          h("div", { style: css.label }, "适配器设置"),
          (state?.schema || []).map((field) => h("div", { key: field.key, style: css.row },
            h("span", { style: css.label }, field.label),
            h(TextField, {
              type: field.kind === "number" ? "number" : "text",
              min: field.min,
              max: field.max,
              value: draft[field.key] ?? "",
              onChange: (event) => setDraft({ ...draft, [field.key]: event.target.value }),
            }))),
          h(Button, { variant: "primary", size: "sm", disabled: busy === "settings", onClick: saveSettings }, busy === "settings" ? T.busy : "保存")))
    }

    function apply(ctx) {
      // The adapter card lives inside Ouk core's 「适配器」 tab; there is no
      // separate settings section of its own. Wrap the registration in
      // `inject` so it lands even when the core section registers later.
      ctx.slots.inject("ouk.settings.tab", () => ctx.slots.register({
        name: "ouk.settings.tab",
        id: "delta-chat",
        label: () => "Delta Chat",
      }, Section))
    }

    const inject = ["slots"]

    return { apply, inject }
  },
})
