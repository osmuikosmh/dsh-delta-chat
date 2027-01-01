window.__ModuleLoader__.load({
  id: "dsh-ouk-core",
  factory: (require) => {
    const React = require("react")
    const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } = React
    const h = React.createElement
    // Dialogs must escape the settings page's transform (tab animations) and
    // its scroll container, or `position: fixed` lands somewhere invisible.
    const createPortal = (() => {
      try { return require("react-dom").createPortal } catch { return null }
    })()

    /**
     * Theme variables are set on an app-shell element, not on <body>, so a
     * portal into body renders with no colours at all (a black veil and no
     * dialog). Walk up from our own node to the nearest themed ancestor.
     */

    /**
     * The settings page lives inside whatever width the host gives it: a phone
     * gives ~360px, a desktop panel ~600. Inline styles cannot carry media
     * queries, so components read the width and switch layouts themselves.
     */
    function useNarrow(breakpoint = 520) {
      const read = () => typeof window !== "undefined" && Number(window.innerWidth) > 0 && window.innerWidth <= breakpoint
      const [narrow, setNarrow] = useState(read)
      useEffect(() => {
        if (typeof window === "undefined" || !window.matchMedia) return undefined
        const query = window.matchMedia(`(max-width: ${breakpoint}px)`)
        const update = () => setNarrow(query.matches)
        update()
        query.addEventListener?.("change", update)
        return () => query.removeEventListener?.("change", update)
      }, [breakpoint])
      return narrow
    }

    function themeHost(node) {
      let element = node
      while (element && element !== document.body) {
        try {
          if (getComputedStyle(element).getPropertyValue("--dsw-alias-bg-layer-1").trim()) return element
        } catch {}
        element = element.parentElement
      }
      return document.body
    }

    const API = "/dsh-ouk/api"

    // DSH web components, when the host provides them. The adapter card is a
    // plain DOM build in node tests, so a missing module must not throw.
    const UI = (() => {
      try { return require("@deepseek-ai/dsh-client-ui-primitives/client") } catch { return null }
    })()
    const Button = (props) => (UI?.Button ? h(UI.Button, props) : h("button", { type: "button", ...props }))
    const TextField = (props) => (UI?.Input ? h(UI.Input, props) : h("input", props))
    const Toggle = (props) => (UI?.Switch ? h(UI.Switch, props) : h("button", { type: "button", role: "switch", "aria-checked": Boolean(props.checked), onClick: () => props.onChange?.(!props.checked) }))
  const TAB_IDS = ["core", "people", "prompts", "memory", "time", "adapters", "trash"]

  /**
 * The tab strip keeps its own pill look; the fields below follow the host's
 * look (subtle border, layer-3 background). Classes are prefixed so they can
 * never collide with another plugin's stylesheet.
 */
const SETTINGS_CSS = `
.ouk-select,.ouk-textarea{box-sizing:border-box;width:100%;min-width:0;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;background:var(--dsw-alias-bg-layer-3);border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);outline:none}
.ouk-select{height:32px;padding:0 8px}
.ouk-textarea{min-height:180px;padding:10px 12px;resize:vertical;line-height:1.6;font-family:var(--ds-font-family-code)}
.ouk-select:focus,.ouk-textarea:focus{border-color:var(--dsw-alias-state-business-primary)}
/* The permission menu sits inside a folded card; unhide its overflow while open. */
[data-ouk-fold]:has([data-ouk-dropdown="permission"][aria-expanded="true"]) > div:last-child{overflow:visible!important}
/* Tab strip: copied from dsh-claude-style — one row that stretches, a 3-column
   grid once the strip is narrow, so labels are never truncated. */
.ouk-strip{container-type:inline-size;align-self:stretch;font-size:13px}
.ouk-tabs{display:flex;width:100%;box-sizing:border-box;flex-wrap:wrap;gap:2px;padding:2px;border-radius:9px;background:var(--dsw-alias-interactive-bg-hover);position:relative}
.ouk-tabs>[role=tab]{flex:1 1 0;min-width:max-content;padding:4px 8px;font-size:inherit;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:5px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;position:relative;box-sizing:border-box;font-family:inherit;transition:background-color .12s,color .12s}
.ouk-tabs>[role=tab]:hover:not([data-active]){color:var(--dsw-alias-label-primary)}
.ouk-tabs>[role=tab][data-active]{color:var(--dsw-alias-label-primary);background:transparent}
/* Sliding focus pill, same device as dsh-claude-style: one absolutely
   positioned layer whose transform/size transition whenever the tab changes. */
.ouk-tabs[data-ouk-pill]:before{content:"";position:absolute;left:0;top:0;z-index:0;border-radius:7px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 1px 2px rgba(0,0,0,.10),0 0 0 .5px rgba(0,0,0,.06);width:var(--ouk-pill-w,0px);height:var(--ouk-pill-h,0px);transform:translate(var(--ouk-pill-x,0px),var(--ouk-pill-y,0px));pointer-events:none;transition:transform .24s cubic-bezier(.22,.61,.36,1),width .24s cubic-bezier(.22,.61,.36,1),height .24s cubic-bezier(.22,.61,.36,1)}
.ouk-tabs>[role=tab]{z-index:1}
.ouk-tab-icon{flex:none;width:14px;height:14px}
@container (max-width: 39em){.ouk-tabs{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}.ouk-tabs>[role=tab]{min-width:0}}
/* Page swap: the leaving page is a cropped DOM clone; both layers run the
   same decelerating fade+shift+focus-pull as dsh-claude-style. */
.ouk-pages{position:relative}
.ouk-leaving{position:absolute;top:0;left:0;right:0;pointer-events:none}
.ouk-rows{display:flex;flex-direction:column;min-inline-size:0;margin:0;padding:0;border:0}
.ouk-rows[data-ouk-page-enter]{animation:ouk-page-in .25s cubic-bezier(.22,1,.36,1)}
.ouk-rows[data-ouk-page-enter=forward],.ouk-rows[data-ouk-page-leave=back]{--ouk-page-shift:8px}
.ouk-rows[data-ouk-page-enter=back],.ouk-rows[data-ouk-page-leave=forward]{--ouk-page-shift:-8px}
.ouk-rows[data-ouk-page-leave]{animation:ouk-page-out .25s cubic-bezier(.22,1,.36,1) forwards}
@keyframes ouk-page-in{0%{opacity:0;transform:translateX(var(--ouk-page-shift));filter:blur(3px)}to{opacity:1;transform:none;filter:blur(0)}}
@keyframes ouk-page-out{0%{opacity:1;transform:none;filter:blur(0)}to{opacity:0;transform:translateX(var(--ouk-page-shift));filter:blur(3px)}}
`

const TAB_ICONS = {
    core: [
      ["path", { d: "M4 7h16" }],
      ["path", { d: "M4 17h16" }],
      ["circle", { cx: 9, cy: 7, r: 2 }],
      ["circle", { cx: 15, cy: 17, r: 2 }],
    ],
    people: [
      ["circle", { cx: 12, cy: 8, r: 3.2 }],
      ["path", { d: "M5 20c0-3.6 3-5.6 7-5.6s7 2 7 5.6" }],
    ],
    prompts: [
      ["path", { d: "M4 5h16v10H9l-5 4z" }],
    ],
    memory: [
      ["ellipse", { cx: 12, cy: 6, rx: 7, ry: 3 }],
      ["path", { d: "M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6" }],
    ],
    time: [
      ["circle", { cx: 12, cy: 12, r: 8 }],
      ["path", { d: "M12 8v4l3 2" }],
    ],
    adapters: [
      ["path", { d: "M9 3v6M15 3v6M7 9h10v3a5 5 0 0 1-10 0z" }],
      ["path", { d: "M12 17v4" }],
    ],
    trash: [
      ["path", { d: "M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5" }],
    ],
  }

  function tabIcon(id) {
    const parts = TAB_ICONS[id] || []
    return h("svg", {
      width: 12, height: 12, viewBox: "0 0 24 24", fill: "none",
      stroke: "currentColor", strokeWidth: 1.9,
      strokeLinecap: "round", strokeLinejoin: "round",
      "aria-hidden": true,
    }, parts.map(([tag, props], index) => h(tag, { key: index, ...props })))
  }

    const adapterStateText = (state) => ({
      up: "运行中",
      down: "已停止",
      starting: "启动中",
      stopping: "停止中",
      disabled: "已停用",
      absent: "未接入",
    }[state] || state || "—")

    let CLIENT_CTX = null

    const TEXTS = {
      title: "Ouk core",
      intro: "Ouk 内核的设置：人、会话、记忆与提示词都在这里；各聊天适配器有自己的卡片。",
      tabs: { core: "核心", people: "用户", prompts: "提示词", memory: "记忆", time: "时间", adapters: "适配器", trash: "回收站" },
      peopleHint: "一个用户可以有多个地址；合并后记忆和主人身份在所有适配器上通用。",
      setOwner: "设为主人",
      personId: "内核用户 ID",
      merge: "合并到此用户",
      mergeTargetId: "要并入的用户 id",
      mergeHint: "输入另一个内核用户 id；对方的身份、记忆和会话会并入当前用户，当前用户 id 保留。",
      mergeNeedId: "请输入要并入的用户 id",
      mergeSelf: "不能把自己合并到自己",
      mergeMissing: "找不到用户",
      mergeFailed: "合并失败",
      status: "状态",
      running: "运行中",
      paused: "已关闭",
      stopped: "已停止",
      dataDir: "数据目录",
      owner: "主人",
      model: "对话模型",
      agentPreset: "Agent 预设",
      agentPresetHint: "对话模型使用的 DSH Agent 预设，决定这一轮能用的工具和提示词；留空跟随 DSH 默认，切换后下一条消息会用新预设重新开会话。",
      agentPresetDefault: "DSH 默认",
      permissionPlaceholder: "选择权限",
      agentPresetUnavailable: "DSH 当前没有提供可选的 Agent 预设。",
      utility: "辅助模型",
      utilityHint: "提示词翻译、工具判断、后台反思和整理记忆这类内部调用走这个模型；留空就跟聊天模型一致。",
      prefilter: "第一层过滤模型",
      prefilterHint: "群消息先由这个低思考模型过滤：只放行可能是在找 AI、且进来的消息没有恶意刷屏、骚扰机器人或卡死模型企图的，通过后才交给判断模型；不会因为 AI 之后可能群发或批量 @ 别人而拒绝。留空沿用默认对话模型，思考等级默认最低（优先 Low）。",
      utilityPreset: "判断模型 · Agent 预设",
      prefilterPreset: "第一层过滤模型 · Agent 预设",
      filterPresetNone: "不使用预设",
      filterPresetHint: "只借用预设里的 persona 系统提示词，不加载预设中的工具；留空不使用预设。",
      modelPick: "选择模型",
      effort: "思考等级",
      foldOpen: "展开",
      foldClose: "收起",
      modelDefault: "默认（用上面的默认对话模型）",
      effortDefault: "模型默认",
      effortLowest: "最低（优先 Low）",
      unbound: "未绑定",
      pairCode: "配对码",
      pairCodeCopy: "复制",
      pairCodeCopied: "已复制",
      pairCodeHint: "在聊天里发送当前适配器的配对命令生成 60 秒有效的配对码，再让那个人带上六位配对码完成绑定。配对码只在本机设置页显示。",
      pairCodeLeft: "{n} 秒内有效",
      tidy: "整理会话",
      tidyHint: "每个人工作区只留一个会话，其余归档；启动和关闭内核时也会自动做一次。",
      tidyDone: "归档了 {n} 个会话",
      clearCache: "清理缓存",
      clearCacheRunning: "清理中…",
      clearCacheDone: "清理完成",
      clearCacheConfirm: "确认删除",
      clearCacheCancelled: "已取消清理",
      clearCacheHint: "先让对话模型列出工作区里用不着的文件，由判断模型逐个校验；预显示可释放空间和工作区总占用，确认后才真正删除。",
      evolveTitle: "自我进化",
      evolveHint: "后台小模型在对话后提炼记忆和教训；不经过聊天代理，不执行工具。开关在下面的设置里。",
      evolveCalls: "今日后台调用",
      evolveRules: "自己的教训（全局）",
      evolveRulesEmpty: "还没有教训",
      evolvePeople: "每个人的学习状态",
      evolveReflect: "立即反思",
      evolveConsolidate: "整理记忆",
      evolveLast: "上次：{time} · 记下 {n} 条",
      evolveNever: "还没运行过",
      evolveDrafts: "技能草稿",
      evolveDraftsEmpty: "还没有技能草稿",
      evolvePromote: "提升为技能",
      evolveDone: "已处理",
      evolvePromptTitle: "关于这个人，最近的反思",
      listEmpty: "暂无",
      people: "人",
      conversations: "会话",
      persona: "人格与说话方式（prompts/persona.md）",
      limits: "硬性限制（prompts/limits.md）",
      translatePrompts: "翻译提示词",
      translatingPrompts: "翻译中…",
      translateReady: "英文缓存已是最新",
      translateNeeded: "提示词改过，等待翻译成英文",
      translateError: "翻译失败：{error}",
      skillInstall: "安装 skill",
      skillInstalled: "skill 已安装",
      skillHint: "把 ouk-adapter-dev skill 复制到 ~/.dsh/skills/，方便以后让模型开发适配器。",
      skillDone: "skill 已安装到 {path}",
      save: "保存",
      saving: "保存中…",
      saved: "已保存",
      unsaved: "有未保存的修改",
      settings: "内核设置",
      settingsHint: "这些是内核的旋钮：节奏、记忆上限、子智能体限制。适配器的设置在各适配器卡片里。",
      coreStatusTitle: "内核状态",
      coreStatusHint: "运行状态、数据目录、主人、配对码和会话整理。",
      memoryHint: "这里是人，不是会话：它想记的时候会用 ouk_note 写下来，没有条数门槛。点「编辑」可以改长期记忆。与具体人或群无关的常识统一放在「全局知识」。",
      globalKnowledge: "全局知识",
      globalKnowledgeHint: "不属于某个人或某个群、以后在任何聊天都可能用到的知识。",
      edit: "编辑",
      cancel: "取消",
      memoryLabel: "记忆（压缩后）",
      tags: "标签",
      tagsHint: "给这个人几个短标签，方便以后快速认出来。用逗号分隔，不要加标点符号。",
      tagsPlaceholder: "例如：学生，喜欢猫",
      transcriptLabel: "原文（一行一条，我: / 对方:）",
      memorySaved: "记忆已保存",
      notes: "条笔记",
      back: "返回",
      memoryOf: "记忆 ·",
      longMemory: "长期记忆",
      memoryItems: "记忆条目",
      history: "原文记录",
      historyCard: "对话记录",
      longMemoryPlaceholder: "输入长期记忆内容…",
      confirmDelete: "确认删除",
      download: "下载",
      sticker: "[贴纸]",
      expired: "已过期",
      levelLabel: "等级",
      weightLabel: "权重",
      edit: "编辑",
      editMemoryItem: "编辑记忆条目",
      editHistoryEntry: "编辑原文",
      triggers: "触发词（逗号分隔）",
      loading: "加载中…",
      listEnd: "没有更多了",
      addMemory: "新增一条",
      delete: "删除",
      deleting: "删除中…",
      deletePersonConfirm: "要删除这个用户吗？请选择删除范围，再点一次才会执行；内核删除会先移入回收站。",
      deleteAdapterOnly: "仅删适配器联系人",
      deleteBoth: "适配器 + 内核都删",
      deletePersonOwner: "注意：这是当前主人，选“适配器 + 内核都删”会解除主人绑定。",
      deletePersonNoIdentity: "这个用户没有绑定适配器地址，只能删除内核记录。",
      deleteGroupConfirm: "要删除这个群聊吗？会先把内核里的群记录、群会话、日程、记忆和工作区移入回收站；群成员和平台上的群不受影响。",
      deleteGroup: "删除群聊",
      deleteMergedConfirm: "这是合并用户组。请选择删除其中一个用户，还是删除整个合并用户组。",
      deleteMergedOne: "删除其中一个用户",
      deleteMergedGroup: "删除整个合并用户组",
      deleteMemberPick: "选择要删除的用户：",
      deleteMemberCurrent: "当前主用户",
      deleteBack: "返回",
      split: "分离用户",
      splitHint: "勾选要分离的合并用户；分离后它们会成为独立用户，并保留当前的记忆、标签、工作区和各自的会话。",
      splitConfirm: "确认分离",
      splitNeed: "请先勾选要分离的用户",
      splitDone: "已分离 {n} 个用户",
      splitFailed: "分离用户失败",
      trashTitle: "回收站",
      trashHint: "这里保存从内核设置页删除的用户、群聊、记忆、原文和日程；超过基础设置里的保留天数后会自动永久删除。",
      trashEmpty: "回收站是空的",
      trashExpires: "还剩 {n} 天自动删除",
      trashRestore: "恢复",
      trashPurge: "永久删除",
      trashDeleteConfirm: "永久删除这条回收站记录，且无法恢复？",
      trashKindPerson: "用户",
      trashKindGroup: "群聊",
      trashKindMemory: "记忆",
      trashKindHistory: "原文",
      trashKindSchedule: "日程",
      deletePersonDone: "已删除",
      deletePersonFailed: "删除用户失败",
      masterSwitch: "总开关",
      masterSwitchHint: "关掉后内核完全静默：适配器停用、不再收消息、定时器暂停，数据不会动。",
      emptyMemory: "还没记下什么",
      turns: "条原文",
      memoryChars: "字记忆",
      noMemory: "还没有压缩记忆",
      timeHint: "唤醒节奏由聊天适配器决定（在它的适配器卡片里改间隔）。内核只在收到消息时推进会话。",
      schedules: "日程",
      schedulesEmpty: "当前没有日程。模型说「二十分钟后提醒我」时会自动出现在这里。",
      scheduleEvery: "每 {n} 分钟",
      scheduleOnce: "一次",
      scheduleCancel: "取消",
      scheduleNoTarget: "（未绑定会话）",
      scheduleNoConversation: "还没有任何会话，等人发来第一条消息后才能添加日程。",
      scheduleAdd: "添加日程",
      scheduleEditTitle: "编辑日程",
      scheduleAddTitle: "新建日程",
      scheduleTarget: "给哪个会话",
      scheduleTime: "目标时间",
      scheduleRepeat: "重复间隔（分钟，留空表示一次）",
      scheduleContent: "到点要做什么",
      scheduleEdit: "编辑",
      scheduleSave: "保存",
      adaptersHint: "每个适配器在设置页左侧注册自己的卡片；这里列出内核看到的状态。",
      adaptersKernelOff: "内核总开关已关闭：适配器全部暂停，打开内核后按原开关恢复。",
      adapterMissing: "没有安装适配器：只装了内核，收不到任何消息。",
      commandPrefixes: "命令前缀",
      commandPrefixKernel: "内核前缀",
      commandPrefixAdapter: "适配器前缀",
      commandPrefixNone: "无",
      commandPrefixEmpty: "未声明（这个适配器不会识别命令）",
      commandPrefixUnavailable: "适配器启动后显示",
      empty: "（无）",
    }

    const css = {
    modalBackdrop: {
      position: "fixed",
      inset: 0,
      background: "rgba(0, 0, 0, 0.48)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: 16,
      zIndex: 80,
    },
    modalPanel: {
      width: "min(680px, 100%)",
      maxHeight: "82vh",
      overflowY: "auto",
      background: "var(--dsw-alias-bg-layer-1, #1b1b1f)",
      color: "var(--dsw-alias-label-primary, #f2f2f4)",
      border: "0.5px solid var(--dsw-alias-border-l4, rgba(255,255,255,0.12))",
      borderRadius: "var(--dsw-radius-md, 12px)",
      boxShadow: "var(--dsw-elevation-soft, 0 18px 48px rgba(0,0,0,0.45))",
      padding: 16,
      display: "flex",
      flexDirection: "column",
      gap: 10,
    },
      chatList: {
        display: "flex", flexDirection: "column", minWidth: 0, maxWidth: "100%",
        padding: "2px 0",
      },
      bubble: {
        maxWidth: "100%", padding: "8px 12px", borderRadius: 12, fontSize: 13, lineHeight: 1.6,
        border: "1px solid var(--dsw-alias-border-l4)", minWidth: 0, cursor: "context-menu",
      },
      bubbleAi: {
        background: "var(--dsw-alias-bg-layer-3)",
        borderTopLeftRadius: 4,
      },
      bubbleUser: {
        background: "var(--dsw-alias-state-business-primary)",
        color: "#fff",
        borderColor: "transparent",
        borderTopRightRadius: 4,
      },
      quoteBox: {
        fontSize: 11, lineHeight: 1.5, opacity: 0.75, marginBottom: 6,
        paddingLeft: 8, borderLeft: "2px solid currentColor",
        overflow: "hidden", textOverflow: "ellipsis", display: "-webkit-box",
        WebkitLineClamp: 2, WebkitBoxOrient: "vertical",
      },
      attachCard: {
        position: "relative", maxWidth: 260, borderRadius: 10, overflow: "hidden",
        border: "1px solid var(--dsw-alias-border-l4)", background: "var(--dsw-alias-bg-layer-3)",
      },
      attachRow: { display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", minWidth: 0 },
      attachIcon: { display: "inline-flex", color: "var(--dsw-alias-label-tertiary)", flex: "none" },
      attachName: {
        fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0,
      },
      attachExpired: {
        position: "absolute", inset: 0, zIndex: 2, display: "flex",
        alignItems: "center", justifyContent: "center", fontSize: 12,
        color: "#fff", background: "rgba(0,0,0,.55)",
      },
      attachDownload: {
        position: "absolute", right: 4, bottom: 4, display: "inline-flex", alignItems: "center",
        justifyContent: "center", width: 24, height: 24, borderRadius: 6, color: "#fff",
        background: "rgba(0,0,0,.5)", textDecoration: "none",
      },
      playOverlay: {
        position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center",
        color: "#fff", background: "rgba(0,0,0,.35)",
      },
      menu: {
        position: "fixed", zIndex: 50, display: "flex", flexDirection: "column", minWidth: 128,
        padding: 4, borderRadius: 10, border: "1px solid var(--dsw-alias-border-l4)",
        background: "var(--dsw-alias-bg-layer-1)", boxShadow: "var(--dsw-elevation-soft)",
      },
      menuItem: {
        textAlign: "left", padding: "7px 10px", border: "none", borderRadius: 6, background: "none",
        color: "inherit", font: "inherit", cursor: "pointer",
      },
      menuDanger: { color: "var(--dsw-alias-state-error-primary, #c0392b)" },
      memSection: {
        border: "1px solid var(--dsw-alias-border-l4)",
        borderRadius: "var(--dsw-radius-md)",
        background: "var(--dsw-alias-bg-layer-1)",
        // Collapsed and expanded cards must line up the same: the header owns
        // the vertical rhythm, the body only adds its own bottom padding.
        padding: "0 12px",
      },
      memList: {
        display: "flex", flexDirection: "column", gap: 10,
        minWidth: 0, maxWidth: "100%", boxSizing: "border-box", overflowX: "hidden",
      },
      memBody: { padding: "0 0 12px" },
      memGrid: {
        display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
        gap: 10, minWidth: 0, maxWidth: "100%", overflow: "hidden",
      },
      memCard: {
        position: "relative", display: "flex", flexDirection: "column", gap: 8,
        height: 156, boxSizing: "border-box", padding: "10px 12px",
        border: "1px solid var(--dsw-alias-border-l4)",
        borderRadius: "var(--dsw-radius-md)",
        background: "var(--dsw-alias-bg-layer-3)",
        overflow: "hidden", minWidth: 0,
      },
      memText: {
        flex: 1, minHeight: 0, fontSize: 12, lineHeight: 1.55,
        color: "var(--dsw-alias-label-secondary)",
        overflow: "hidden", display: "-webkit-box",
        WebkitLineClamp: 3, WebkitBoxOrient: "vertical",
      },
      memFoot: { display: "flex", alignItems: "center", gap: 8, fontSize: 11 },
      memActions: { position: "absolute", top: 8, right: 8, display: "flex", gap: 2 },
      iconButton: {
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        width: 24, height: 24, border: "none", borderRadius: 6, cursor: "pointer",
        background: "transparent", color: "var(--dsw-alias-label-tertiary)", padding: 0,
      },
      iconDanger: { color: "var(--dsw-alias-state-error-primary, #c0392b)", background: "var(--dsw-alias-bg-layer-1)" },
      badge: {
        fontSize: 10, lineHeight: "16px", padding: "0 6px", borderRadius: 8,
        background: "var(--dsw-alias-bg-layer-1)", color: "var(--dsw-alias-label-tertiary)",
        whiteSpace: "nowrap",
      },
      chevron: { display: "inline-flex", transition: "transform 160ms" },
      sectionHead: {
        display: "flex", alignItems: "center", gap: 10, width: "100%",
        height: 46, padding: 0, border: "none", borderRadius: 0, background: "transparent",
        cursor: "pointer", color: "inherit", font: "inherit", textAlign: "left",
        boxSizing: "border-box", outline: "none", userSelect: "none",
      },
      entryList: {
        maxHeight: 340, overflowY: "auto", overflowX: "hidden",
        display: "flex", flexDirection: "column", minWidth: 0,
      },
      entryRow: {
        display: "flex", alignItems: "center", gap: 8, width: "100%", height: 46,
        flex: "none", padding: "0 4px", border: "none", borderRadius: 8,
        background: "none", color: "inherit", font: "inherit", cursor: "pointer",
        textAlign: "left", overflow: "hidden",
      },
      entryText: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
      error: { color: "var(--dsw-alias-state-error-primary, #c0392b)", fontSize: 12 },
      wrap: { display: "flex", flexDirection: "column", gap: 14, height: "100%", minHeight: 0, minWidth: 0, width: "100%", maxWidth: "100%", boxSizing: "border-box", overflowY: "auto", overflowX: "hidden", paddingRight: 6 },
      intro: { color: "var(--dsw-alias-label-secondary)", fontSize: 13, lineHeight: 1.6 },
      tabs: {
        position: "relative",
        width: "100%",
        boxSizing: "border-box",
        minWidth: 0,
        // auto-fit stretches the tabs across the row on a wide window and
        // wraps them on a phone, without ever truncating a label.
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(84px, 1fr))",
        gap: 4,
        padding: 4,
        borderRadius: 12,
        background: "rgba(120, 120, 128, 0.03)",
        border: "1px solid var(--dsw-alias-border-l1)",
      },
      tabGlow: {
        position: "absolute",
        top: 4,
        left: 4,
        width: 0,
        height: 21,
        borderRadius: 7,
        background: "var(--dsw-alias-bg-layer-1, #fff)",
        boxShadow: "0 1px 2px rgba(0,0,0,0.10), 0 0 0 0.5px rgba(0,0,0,0.06)",
        transition: "left 260ms cubic-bezier(.22,.68,.25,1), top 260ms cubic-bezier(.22,.68,.25,1), width 260ms ease, height 260ms ease",
        pointerEvents: "none",
      },
      tab: {
        position: "relative",
        zIndex: 1,
        flex: "0 0 auto",
        whiteSpace: "nowrap",
        minWidth: 0,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
        height: 21,
        minHeight: 21,
        maxHeight: 21,
        boxSizing: "border-box",
        margin: 0,
        border: "none",
        borderRadius: 7,
        background: "transparent",
        color: "var(--dsw-alias-label-secondary)",
        padding: "0 6px",
        cursor: "pointer",
        fontSize: 11,
        lineHeight: "14px",
        whiteSpace: "nowrap",
        transition: "color 160ms ease",
      },
      tabOn: {
        color: "var(--dsw-alias-label-primary)",
      },
      card: { border: "0.5px solid var(--dsw-alias-border-l2)", borderRadius: 12, padding: 14, display: "flex", flexDirection: "column", gap: 10, minWidth: 0, background: "var(--dsw-alias-bg-layer-2)" },
      sectionTitle: { fontSize: 13, fontWeight: 600, lineHeight: 1.5, color: "var(--dsw-alias-label-primary)" },
      subTitle: { fontSize: 12.5, fontWeight: 500, lineHeight: 1.5, color: "var(--dsw-alias-label-secondary)" },
      label: { fontSize: 12, lineHeight: 1.5, color: "var(--dsw-alias-label-secondary)" },
      value: { fontSize: 14, color: "var(--dsw-alias-label-primary)", wordBreak: "break-all" },
      dropdown: { display: "inline-flex", alignItems: "center", gap: 8, maxWidth: "100%", minWidth: 0, height: 34, padding: "0 12px", borderRadius: "var(--dsw-radius-md, 8px)", border: "0.5px solid var(--dsw-alias-border-l4)", backgroundColor: "var(--dsw-alias-bg-layer-3)", color: "var(--dsw-alias-label-primary)", font: "inherit", fontSize: 13, lineHeight: 1.5, cursor: "pointer", boxSizing: "border-box" },
      dropdownChevron: { flex: "none", fontSize: 10, opacity: 0.6 },
      input: { width: 120, textAlign: "right", borderRadius: 8, border: "1px solid var(--dsw-alias-border-l1)", background: "transparent", color: "inherit", padding: "4px 8px", fontSize: 13 },
      textarea: { width: "100%", minHeight: 200, borderRadius: 10, border: "1px solid var(--dsw-alias-border-l1)", background: "transparent", color: "inherit", padding: 10, fontSize: 13, lineHeight: 1.6, fontFamily: "inherit" },
      btn: { alignSelf: "flex-start", border: "1px solid var(--dsw-alias-border-l2)", background: "transparent", color: "inherit", padding: "6px 14px", borderRadius: 8, cursor: "pointer", fontSize: 13 },
      row: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "7px 0", borderBottom: "1px solid var(--dsw-alias-border-l1)", minWidth: 0 },
      muted: { color: "var(--dsw-alias-label-secondary)", fontSize: 12, lineHeight: 1.5, overflowWrap: "anywhere" },
      chevron: {
        flex: "0 0 auto",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        color: "var(--dsw-alias-label-tertiary)",
        transition: "transform 160ms ease",
      },
      foldLink: {
        appearance: "none",
        WebkitAppearance: "none",
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        margin: 0,
        padding: "2px 4px",
        border: 0,
        borderRadius: 6,
        background: "none",
        color: "var(--dsw-alias-label-tertiary)",
        font: "inherit",
        fontSize: 12,
        lineHeight: "16px",
        cursor: "pointer",
        transition: "color 140ms ease",
      },
      entryScroll: { maxHeight: 420, overflowY: "auto", paddingRight: 4 },
    }

    async function call(action, payload) {
      const response = await fetch(API, {
        method: action ? "POST" : "GET",
        headers: { "Content-Type": "application/json" },
        body: action ? JSON.stringify({ action, ...payload }) : undefined,
      })
      return response.json()
    }

    /** Rendered entries of the slot adapters register their own tab into. */
    /**
 * Adapter cards live in a child slot the core declares on its own settings
 * section. The tab draws the card frame itself and asks `renderSlot` for the
 * inside, so the fold control sits in the card's bottom-left corner and the
 * card only takes space when opened.
 */
    // Host menus position their portaled list with CSS anchor positioning. On
    // browsers without it the fallback rules leave a fixed list off-screen.
    const canPositionHostMenu = () => {
      if (!UI?.Menu) return false
      try {
        return typeof CSS !== "undefined" && typeof CSS.supports === "function"
          && CSS.supports("anchor-name: --ouk-anchor")
          && CSS.supports("position-anchor: --ouk-anchor")
          && CSS.supports("top: anchor(bottom)")
      } catch {
        return false
      }
    }
    // Portal the host Menu to the body so opening it neither grows the trigger's
    // parent nor puts the list under the settings panel's own stacking layer.
    const Dropdown = ({ current, options, placeholder, onPick, align = "start", testId, inlineMenu = false }) => {
      const [open, setOpen] = React.useState(false)
      const selected = options.find((option) => option && option.type !== "label" && option.id === current)
      const label = selected ? (selected.selectedLabel || selected.label) : placeholder
      const useHostMenu = Boolean(UI?.Menu) && (inlineMenu || canPositionHostMenu())
      if (!useHostMenu) {
        const groups = []
        let loose = null
        for (const option of options) {
          if (option?.type === "label") {
            const group = { label: option.text, options: [] }
            groups.push(group)
            loose = group
          } else if (loose) {
            loose.options.push(option)
          } else {
            if (groups.length === 0) groups.push({ label: null, options: [] })
            groups[0].options.push(option)
          }
        }
        const hasEmpty = options.some((option) => option && option.type !== "label" && option.id === "")
        return h("select", {
          className: "ouk-select", "data-ouk-dropdown": testId || "",
          value: current || "",
          onChange: (event) => onPick(event.target.value),
        },
          hasEmpty ? null : h("option", { value: "" }, placeholder),
          groups.map((group, index) => group.label != null
            ? h("optgroup", { key: `group:${index}`, label: group.label },
              group.options.map((option) => h("option", { key: option.id, value: option.id }, option.label)))
            : group.options.map((option) => h("option", { key: option.id, value: option.id }, option.label))))
      }
      const anchor = h("button", {
        type: "button",
        className: "ouk-dropdown",
        "data-ouk-dropdown": testId || "",
        "aria-haspopup": "menu",
        "aria-expanded": open,
        title: typeof label === "string" ? label : undefined,
        style: css.dropdown,
        onClick: () => setOpen((value) => !value),
      },
        h("span", { style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, label),
        h("span", { style: { ...css.dropdownChevron, flex: "none", display: "inline-flex", alignItems: "center" }, "aria-hidden": true },
          UI?.IconChevronDownOutlineRegular ? h(UI.IconChevronDownOutlineRegular, { size: 12 }) : "▾"))
      // Menu renders the anchor itself; rendering it twice would put two
      // identical triggers on screen and make a click on the copy Menu does
      // not own look like "outside" (the menu closes under the cursor).
      return h(UI.Menu, {
        open,
        onClose: () => setOpen(false),
        items: options,
        selectedId: current || "",
        onSelect: (id) => { setOpen(false); onPick(id) },
        align,
        portal: !inlineMenu,
        minWidthFromAnchor: !inlineMenu,
        anchor,
      })
    }

    /** The first opaque background above a node: what the page actually shows. */
    function pageBackground(node) {
      let element = node?.parentElement || null
      while (element) {
        const color = window.getComputedStyle(element).backgroundColor
        if (color && color !== "transparent" && !/rgba\(0, 0, 0, 0\)/.test(color)) return color
        element = element.parentElement
      }
      return "var(--dsw-alias-bg-base)"
    }


    /**
     * Measured height fold. Content stays mounted for the whole collapse so
     * the height transition has something to animate, and is dropped only
     * after the animation has finished.
     */
    function Fold({ open, children }) {
      const innerRef = useRef(null)
      const [height, setHeight] = useState(0)
      // The body is captured while open and kept for the collapse animation.
      const [content, setContent] = useState(open ? children : null)

      useLayoutEffect(() => {
        if (open && children) setContent(children)
        const measure = () => {
          const node = innerRef.current
          if (!node) return setHeight(0)
          setHeight(open ? node.scrollHeight : 0)
        }
        measure()
        // The body may not be in the DOM yet on the first frame after opening.
        const frame = requestAnimationFrame(measure)
        if (typeof ResizeObserver === "undefined") return () => cancelAnimationFrame(frame)
        const observer = new ResizeObserver(() => { if (open) measure() })
        if (innerRef.current) observer.observe(innerRef.current)
        return () => {
          cancelAnimationFrame(frame)
          observer.disconnect()
        }
      }, [open, children])

      return h("div", {
        onTransitionEnd: () => { if (!open) setContent(null) },
        style: {
          height,
          overflow: "hidden",
          transition: "height 220ms cubic-bezier(.22,.68,.25,1)",
        },
      }, content ? h("div", { ref: innerRef }, content) : null)
    }

    /** A card header that folds its body; everything starts collapsed. */
    function FoldCard({ title, hint, children, testId }) {
      const [open, setOpen] = useState(false)
      return h("div", { style: css.card, "data-ouk-fold": testId || undefined },
        h("div", { style: { display: "flex", alignItems: "center", gap: 10, minWidth: 0 } },
          h("span", { style: { ...css.sectionTitle, flex: 1, minWidth: 0 } }, title),
          h("button", {
            type: "button",
            "aria-expanded": open,
            style: css.foldLink,
            onClick: () => setOpen((value) => !value),
          },
            h("span", null, open ? TEXTS.foldClose : TEXTS.foldOpen),
            h("span", { style: { ...css.chevron, transform: open ? "none" : "rotate(180deg)" } },
              h("svg", {
                width: 10, height: 10, viewBox: "0 0 24 24", fill: "none",
                stroke: "currentColor", strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round",
                "aria-hidden": true,
              }, h("path", { d: "M6 9l6 6 6-6" }))))),
        hint ? h("div", { style: css.muted }, hint) : null,
        h(Fold, { open }, children))
    }

    /** A small flat icon, matching the host's stroke style. */
    function icon(path, size = 14) {
      return h("svg", {
        width: size, height: size, viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": true,
      }, h("path", { d: path }))
    }

    const CARD_DATE = (ts) => {
      const date = new Date(Number(ts) || Date.now())
      if (Number.isNaN(date.getTime())) return ""
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
    }

    const mergedUserLabel = (person) => {
      const base = person?.name || person?.id || ""
      const names = (Array.isArray(person?.mergedUsers) ? person.mergedUsers : [])
        .map((item) => String(item?.name || item?.id || "").trim())
        .filter(Boolean)
      return names.length ? `${base}(${names.join(" · ")})` : base
    }

    const groupChatName = (person) => {
      const name = String(person?.name || "").trim()
      return name && !/^(?:qq:[^|]+\|)?group:/i.test(name) ? name : "未命名群聊"
    }

    const memoryLabel = (person) => person?.kind === "global"
      ? (person.name || "全局知识")
      : person?.kind === "group"
        ? `群聊 · ${groupChatName(person)}`
        : mergedUserLabel(person)

    const peopleLabel = (person) => person?.kind === "group"
      ? `群聊 · ${groupChatName(person)}`
      : `${person?.name || person?.id || ""}${person?.isOwner ? " · 主人" : ""}`

    const historyEntryKey = (entry) => JSON.stringify([String(entry?.conversationKey || ""), entry?.seq ?? entry?.id ?? ""])

    function HistorySourceList({ person, source, reload, onMenu }) {
      const load = useCallback(async (offset) => {
        const data = await call("readMemory", {
          personId: person.id,
          section: "history",
          sourceId: source.id,
          offset,
          limit: 12,
        })
        if (!data.ok) throw new Error(data.error || "读取失败")
        return data
      }, [person.id, source.id, reload])
      return h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
        h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
          h("span", { style: css.label }, `${source.name} · ${TEXTS.history}`),
          h("span", { style: css.muted }, `${Number(source.count) || 0} 条`)),
        h(ChatList, {
          resetKey: `history-${source.id}-${reload}`,
          load,
          onMenu,
          showSender: person?.kind === "group",
        }))
    }

    /**
     * Memory editor. Opening it clears the tab selection; each section stays
     * collapsed and shows only how much is inside until it is expanded.
     */
    function MemoryEditor({ person, onClose }) {
      const narrow = useNarrow()
      const wrapRef = useRef(null)
      const [stats, setStats] = useState({
        items: Number(person.memoryCount) || 0,
        longMemoryChars: Number(person.longMemoryChars) || 0,
        history: Number(person.historyCount) || 0,
      })
      const [open, setOpen] = useState(null)
      const [longMemory, setLongMemory] = useState(null)
      const [draftLong, setDraftLong] = useState("")
      const [tags, setTags] = useState(Array.isArray(person.tags) ? person.tags : [])
      const [draftTags, setDraftTags] = useState(() => (Array.isArray(person.tags) ? person.tags.join("，") : ""))
      const [editing, setEditing] = useState(null)
      const [draft, setDraft] = useState({ text: "", level: "1", weight: "100", triggers: "" })
      const [confirming, setConfirming] = useState(null)
      const [busy, setBusy] = useState("")
      const [error, setError] = useState("")
      const [reload, setReload] = useState(0)
      const [loadingSection, setLoadingSection] = useState("")
      const [preload, setPreload] = useState({})
      const [historySources, setHistorySources] = useState(null)
      const [menu, setMenu] = useState(null)

      // The menu is built as plain DOM on <body>: inside the settings panel a
      // transformed ancestor would offset any fixed/absolute box, and this also
      // works when react-dom is not requireable.
      useEffect(() => {
        if (!menu) return undefined
        try {
        // A modal <dialog> lives in the browser's top layer: the settings
        // panel is a modal dialog too, so no z-index on <body> can cover it.
        const supportsPopover = typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype
        if (!document.getElementById("ouk-menu-css")) {
          const style = document.createElement("style")
          style.id = "ouk-menu-css"
          style.textContent = [
            "dialog.ouk-context::backdrop{background:transparent}",
            ".ouk-menu-item{text-align:left;padding:7px 10px;border:none;border-radius:6px;background:none;font:inherit;cursor:pointer;color:inherit}",
            ".ouk-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.18))}",
            ".ouk-menu-item.danger{color:var(--dsw-alias-state-error-primary,#c0392b)}",
          ].join("")
          document.head.appendChild(style)
        }
        try { activeMenuBox?.remove?.() } catch {}
        activeMenuBox = null
        const box = document.createElement(supportsPopover || document.body.showModal === undefined ? "div" : "dialog")
        if (supportsPopover) {
          box.setAttribute("popover", "manual")
          Object.assign(box.style, { border: "none", padding: "4px", margin: 0, background: "transparent" })
        }
        if (box.tagName === "DIALOG") {
          if (!document.getElementById("ouk-menu-css")) {
            const css = document.createElement("style")
            css.id = "ouk-menu-css"
            css.textContent = "dialog.ouk-context::backdrop{background:transparent}"
            document.head.appendChild(css)
          }
          box.className = "ouk-context"
        }
        Object.assign(box.style, {
          position: "fixed", zIndex: 2147483000, display: "flex", flexDirection: "column",
          minWidth: "128px", padding: "4px", borderRadius: "10px", margin: 0,
          // The UA sheet centres a modal dialog with inset:0 + margin:auto;
          // clearing inset is what lets left/top put it under the pointer.
          inset: "auto",
          border: "1px solid rgba(128,128,128,.35)",
          background: "var(--dsw-alias-bg-layer-1, #2a2b2e)",
          boxShadow: "0 8px 24px rgba(0,0,0,.35)", color: "inherit",
        })
        const place = () => {
          box.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - 152))}px`
          box.style.top = `${Math.max(8, Math.min(menu.y, window.innerHeight - 96))}px`
        }
        place()
        const entry = (label, danger, run) => {
          const button = document.createElement("button")
          button.type = "button"
          button.textContent = label
          button.className = danger ? "ouk-menu-item danger" : "ouk-menu-item"
          button.addEventListener("click", (event) => {
            event.stopPropagation()
            run()
          })
          return button
        }
        box.appendChild(entry(TEXTS.edit, false, () => { beginHistory(menu.entry); setMenu(null) }))
        box.appendChild(entry(menu.confirm ? TEXTS.confirmDelete : TEXTS.delete, true, () => {
          if (!menu.confirm) return setMenu({ ...menu, confirm: true })
          remove({ kind: "history", seq: menu.entry.seq, conversationKey: menu.entry.conversationKey })
          setMenu(null)
        }))
        document.body.appendChild(box)
        activeMenuBox = box
        try {
          if (supportsPopover) box.showPopover()
          else if (box.tagName === "DIALOG") box.showModal()
        } catch {}
        // Clicks inside the menu must not count as "clicked elsewhere": the
        // pointerdown would otherwise remove the box before click lands on it.
        const close = (event) => {
          if (event?.target && box.contains(event.target)) return
          setMenu(null)
        }
        const onScroll = () => setMenu(null)
        const timer = setTimeout(() => {
          document.addEventListener("click", close)
          document.addEventListener("pointerdown", close)
        }, 0)
        window.addEventListener("scroll", onScroll, true)
        return () => {
          clearTimeout(timer)
          document.removeEventListener("click", close)
          document.removeEventListener("pointerdown", close)
          window.removeEventListener("scroll", onScroll, true)
          try {
            if (supportsPopover) box.hidePopover()
            else if (box.tagName === "DIALOG") box.close()
          } catch {}
          box.remove()
          if (activeMenuBox === box) activeMenuBox = null
        }
        } catch (error) {
          // Never let a menu failure take the whole page down.
          console.warn("[ouk] context menu:", error)
        }
        return undefined
      }, [menu])

      const refreshStats = useCallback(async () => {
        const data = await call("readMemory", { personId: person.id, section: "stats" })
        if (data.ok) setStats({ items: Number(data.items) || 0, longMemoryChars: Number(data.longMemoryChars) || 0, history: Number(data.history) || 0 })
      }, [person.id])

      const loadHistorySources = useCallback(async () => {
        const data = await call("readMemory", { personId: person.id, section: "history", offset: 0, limit: 1 })
        if (!data.ok) throw new Error(data.error || "读取失败")
        return Array.isArray(data.sources) ? data.sources : []
      }, [person.id])

      // Counts are computed when the editor opens, not when a section is
      // expanded: the collapsed rows already show how much is inside.
      useEffect(() => { refreshStats().catch(() => {}) }, [refreshStats])

      // Data first, animation second: a section opens only once its body is
      // ready, and the header says so while the read is in flight.
      const openSection = async (id) => {
        setEditing(null)
        setConfirming(null)
        if (open === id) return setOpen(null)
        setLoadingSection(id)
        try {
          if (id === "long") {
            const data = await call("readMemory", { personId: person.id, section: "long" })
            const text = data.ok ? String(data.longMemory || "") : ""
            setLongMemory(text)
            setDraftLong(text)
            setPreload((previous) => ({ ...previous, long: true }))
          } else if (id === "tags") {
            setDraftTags(tags.join("，"))
          } else if (id === "items") {
            const data = await loadItems(0)
            setPreload((previous) => ({ ...previous, items: data }))
          } else {
            setHistorySources(await loadHistorySources())
          }
          setOpen(id)
          refreshStats().catch(() => {})
        } catch (error) {
          setError(String(error?.message || error))
        } finally {
          setLoadingSection("")
        }
      }

      const loadItems = useCallback(async (offset) => {
        const data = await call("readMemory", { personId: person.id, section: "items", offset, limit: 8 })
        if (!data.ok) throw new Error(data.error || "读取失败")
        return data
      }, [person.id, reload])

      // Escape closes the editor from anywhere; the dialog floats over the list
      // so opening an entry deep in the page never scrolls the reader away.
      useEffect(() => {
        if (!editing) return undefined
        const onKey = (event) => { if (event.key === "Escape") setEditing(null) }
        document.addEventListener("keydown", onKey)
        return () => document.removeEventListener("keydown", onKey)
      }, [editing])

      const beginItem = (item) => {
        setEditing({ kind: "item", id: item.id })
        setDraft({
          text: String(item.text || ""),
          level: String(Number(item.level) || 1),
          weight: String(Math.round(Number(item.weight) || 0)),
          triggers: (item.triggers || []).join(", "),
        })
      }

      const beginHistory = (entry) => {
        setEditing({ kind: "history", seq: entry.seq ?? entry.id, conversationKey: entry.conversationKey })
        setDraft({ text: String(entry.text || ""), level: "1", weight: "0", triggers: "" })
      }

      const afterWrite = async () => {
        setEditing(null)
        setConfirming(null)
        // The preloaded page is stale after an edit; let the grid read again.
        setPreload((previous) => ({ ...previous, items: null }))
        setReload((value) => value + 1)
        await refreshStats().catch(() => {})
        if (open === "history") {
          try { setHistorySources(await loadHistorySources()) } catch {}
        }
      }

      const parseTriggerDraft = (value) => String(value || "").split(/[,，]/).map((word) => word.trim()).filter(Boolean)
      const memoryIssues = (() => {
        if (!editing) return []
        const issues = []
        const text = String(draft.text || "").trim()
        if (!text) issues.push("内容不能为空")
        if (editing.kind === "item") {
          const levelRaw = String(draft.level ?? "").trim()
          const weightRaw = String(draft.weight ?? "").trim()
          const level = Number(levelRaw)
          const weight = Number(weightRaw)
          const words = parseTriggerDraft(draft.triggers)
          if (text.length > 2000) issues.push("内容不能超过 2000 字")
          if (levelRaw === "" || !Number.isInteger(level) || level < 1 || level > 3) issues.push("等级只能是 1、2、3 中的一个整数")
          if (weightRaw === "" || !Number.isInteger(weight) || weight < 0 || weight > 1000) issues.push("权重必须是 0 到 1000 之间的整数")
          if (words.length > 8) issues.push("触发词最多 8 个")
          if (words.some((word) => word.length > 32)) issues.push("单个触发词不能超过 32 字")
        } else if (text.length > 20000) {
          issues.push("内容不能超过 20000 字")
        }
        return issues
      })()

      const save = async () => {
        if (!editing) return
        setBusy("save")
        setError("")
        try {
          const result = editing.kind === "item"
            ? await call("saveMemoryItem", {
              personId: person.id,
              id: editing.id,
              text: draft.text,
              level: Number(draft.level),
              weight: Number(draft.weight),
              triggers: parseTriggerDraft(draft.triggers),
            })
            : await call("editHistoryEntry", { personId: person.id, seq: editing.seq, conversationKey: editing.conversationKey, text: draft.text })
          if (!result.ok) throw new Error(result.error || "保存失败")
          await afterWrite()
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const remove = async (target) => {
        setBusy("delete")
        setError("")
        try {
          const action = target.kind === "item" ? "deleteMemoryItem" : "deleteHistoryEntry"
          const result = await call(action, { personId: person.id, id: target.id, seq: target.seq, conversationKey: target.conversationKey })
          if (!result.ok) throw new Error(result.error || "删除失败")
          await afterWrite()
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const longIssues = open === "long" && String(draftLong || "").length > 20000 ? ["长期记忆不能超过 20000 字"] : []
      const saveLong = async () => {
        setBusy("long")
        setError("")
        try {
          const result = await call("setPersonLongMemory", { personId: person.id, text: draftLong || "" })
          if (!result.ok) throw new Error(result.error || "保存失败")
          setLongMemory(draftLong)
          await refreshStats().catch(() => {})
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const parsedTags = String(draftTags || "").split(/[,，、\n]/).map((tag) => tag.trim()).filter(Boolean)
      const tagIssues = (() => {
        if (open !== "tags") return []
        const issues = []
        if (parsedTags.length > 20) issues.push("每个用户最多 20 个标签")
        const long = parsedTags.find((tag) => [...tag].length > 16)
        if (long) issues.push(`每个标签不能超过 16 个字：${long}`)
        const punctuated = parsedTags.find((tag) => /[\p{P}\p{S}]/u.test(tag))
        if (punctuated) issues.push(`标签不能包含标点符号：${punctuated}`)
        return issues
      })()
      const saveTags = async () => {
        setBusy("tags")
        setError("")
        try {
          const result = await call("savePersonTags", { personId: person.id, tags: parsedTags })
          if (!result.ok) throw new Error(result.error || "保存失败")
          const next = Array.isArray(result.tags) ? result.tags : parsedTags
          setTags(next)
          setDraftTags(next.join("，"))
          setOpen("tags")
          await refreshStats().catch(() => {})
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      // Two-step delete: the × turns into 确认删除 for that one card only.
      const deleteButton = (target) => {
        const armed = confirming && confirming.kind === target.kind && confirming.id === target.id && confirming.seq === target.seq && confirming.conversationKey === target.conversationKey
        return h("button", {
          type: "button",
          style: armed ? { ...css.iconButton, ...css.iconDanger, width: "auto", padding: "0 6px", fontSize: 11 } : css.iconButton,
          title: armed ? TEXTS.confirmDelete : TEXTS.delete,
          onClick: (event) => {
            event.stopPropagation()
            if (armed) remove(target)
            else setConfirming({ kind: target.kind, id: target.id, seq: target.seq, conversationKey: target.conversationKey })
          },
        }, armed ? TEXTS.confirmDelete : icon("M6 6l12 12M18 6L6 18"))
      }

      // Only the header row: the card frame belongs to the caller, which wraps
      // header + body once. Wrapping twice produced the double border.
      const section = (id, title, count) => h("div", {
        role: "button",
        tabIndex: 0,
        style: css.sectionHead,
        "aria-expanded": open === id,
        onClick: () => openSection(id),
        onKeyDown: (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openSection(id) } },
      },
        h("span", { style: { ...css.value, flex: 1, textAlign: "left" } }, title),
        h("span", { style: css.muted }, count),
        h("span", { style: { ...css.chevron, transform: open === id ? "rotate(180deg)" : "none" } }, icon("M6 9l6 6 6-6")))

      const longBody = open === "long" ? h("div", { style: { ...css.memBody, paddingTop: 10 } },
        longMemory === null
          ? h("div", { style: css.muted }, TEXTS.loading)
          : h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
            h("textarea", {
              className: "ouk-textarea",
              placeholder: TEXTS.longMemoryPlaceholder,
              value: draftLong,
              spellCheck: false,
              onChange: (event) => setDraftLong(event.target.value),
            }),
            longIssues.length ? h("div", { style: css.error, role: "alert" }, longIssues[0]) : null,
            h("div", { style: { display: "flex", justifyContent: "flex-end", gap: 8 } },
              h(Button, { variant: "outline", size: "sm", onClick: () => setDraftLong(longMemory) }, TEXTS.cancel),
              h(Button, { variant: "primary", size: "sm", disabled: busy === "long" || longIssues.length > 0, onClick: saveLong }, busy === "long" ? TEXTS.saving : TEXTS.save))))
        : null

      const tagsBody = open === "tags" ? h("div", { style: { ...css.memBody, paddingTop: 10 } },
        h("div", { style: css.muted }, TEXTS.tagsHint),
        h(TextField, {
          type: "text",
          placeholder: TEXTS.tagsPlaceholder,
          value: draftTags,
          onChange: (event) => setDraftTags(event.target.value),
        }),
        tagIssues.length ? h("div", { style: css.error, role: "alert" }, tagIssues[0]) : null,
        h("div", { style: { display: "flex", justifyContent: "flex-end", gap: 8 } },
          h(Button, { variant: "outline", size: "sm", onClick: () => setDraftTags(tags.join("，")) }, TEXTS.cancel),
          h(Button, { variant: "primary", size: "sm", disabled: busy === "tags" || tagIssues.length > 0, onClick: saveTags }, busy === "tags" ? TEXTS.saving : TEXTS.save)))
        : null

      const editDialog = editing ? h("div", { style: css.modalBackdrop, onClick: () => setEditing(null), onMouseDown: (event) => event.stopPropagation() },
        h("div", { style: css.modalPanel, onClick: (event) => event.stopPropagation() },
        h("div", { style: { ...css.label, fontSize: 15 } }, editing.kind === "item" ? TEXTS.editMemoryItem : TEXTS.editHistoryEntry),
        h("textarea", {
          className: "ouk-textarea",
          value: draft.text,
          spellCheck: false,
          onChange: (event) => setDraft({ ...draft, text: event.target.value }),
        }),
        editing.kind === "item" ? h("div", { style: { display: "grid", gridTemplateColumns: narrow ? "auto minmax(0, 1fr)" : "auto minmax(0, 1fr) auto minmax(0, 1fr)", alignItems: "center", gap: 8 } },
          h("span", { style: css.muted }, TEXTS.levelLabel),
          h(TextField, { type: "number", min: 1, max: 3, value: draft.level, onChange: (event) => setDraft({ ...draft, level: event.target.value }) }),
          h("span", { style: css.muted }, TEXTS.weightLabel),
          h(TextField, { type: "number", min: 0, max: 1000, value: draft.weight, onChange: (event) => setDraft({ ...draft, weight: event.target.value }) }))
          : null,
        editing.kind === "item" ? h(TextField, { type: "text", placeholder: TEXTS.triggers, value: draft.triggers, onChange: (event) => setDraft({ ...draft, triggers: event.target.value }) }) : null,
        memoryIssues.length ? h("div", { style: css.error, role: "alert" }, memoryIssues[0]) : null,
        h("div", { style: { display: "flex", justifyContent: "flex-end", gap: 8 } },
          h(Button, { variant: "outline", size: "sm", onClick: () => setEditing(null) }, TEXTS.cancel),
          h(Button, { variant: "primary", size: "sm", disabled: busy === "save" || memoryIssues.length > 0, onClick: save }, busy === "save" ? TEXTS.saving : TEXTS.save))))
        : null
      const editForm = editDialog
        ? (createPortal ? createPortal(editDialog, themeHost(wrapRef.current) || document.body) : editDialog)
        : null

      const itemCard = (item) => h("div", { key: item.id, style: css.memCard },
        h("div", { style: { display: "flex", alignItems: "center", gap: 6, paddingRight: 56 } },
          h("span", { style: css.badge }, `L${item.level || 1}`),
          h("span", { style: css.badge }, String(Math.round(Number(item.weight) || 0))),
          (item.triggers || []).slice(0, 2).map((word) => h("span", { key: word, style: css.badge }, word))),
        h("div", { style: css.memText }, String(item.text || "")),
        h("div", { style: css.memFoot },
          h("span", { style: css.muted }, CARD_DATE(item.created)),
          item.uses ? h("span", { style: css.muted }, `用过 ${item.uses} 次`) : null),
        h("div", { style: css.memActions },
          h("button", { type: "button", style: css.iconButton, title: TEXTS.edit, onClick: () => beginItem(item) }, icon("M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z")),
          deleteButton({ kind: "item", id: item.id })))

      return h("div", { style: css.wrap, ref: wrapRef },
        editForm,
        h("div", { style: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 } },
          h(Button, { variant: "outline", size: "sm", onClick: onClose }, TEXTS.back),
          h("span", { style: { ...css.value, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: memoryLabel(person) }, person?.kind === "group" || person?.kind === "global" ? memoryLabel(person) : `${TEXTS.memoryOf} ${memoryLabel(person)}`)),
        person?.kind === "global" ? h("div", { style: { ...css.muted, marginBottom: 2 } }, TEXTS.globalKnowledgeHint) : null,
        error ? h("div", { style: css.error }, error) : null,

        person?.kind === "global" ? null : h("div", { style: css.memSection },
          section("long", TEXTS.longMemory, loadingSection === "long" ? TEXTS.loading : `${stats.longMemoryChars} 字`),
          h(Fold, { open: open === "long" }, longBody)),

        person?.kind === "global" || person?.kind === "group" ? null : h("div", { style: css.memSection },
          section("tags", TEXTS.tags, `${tags.length} 个`),
          h(Fold, { open: open === "tags" }, tagsBody)),

        h("div", { style: css.memSection },
          section("items", TEXTS.memoryItems, loadingSection === "items" ? TEXTS.loading : `${stats.items} 条`),
          h(Fold, { open: open === "items" }, open === "items" ? h("div", { style: { ...css.memBody, paddingTop: 10 } },
            h(VirtualGrid, {
              columns: narrow ? 1 : 2,
              resetKey: `items-${reload}`,
              load: loadItems,
              renderCard: itemCard,
              initial: preload.items,
            }),
            h("div", { style: { marginTop: 10 } },
              h(Button, {
                variant: "outline", size: "sm",
                onClick: () => { setEditing({ kind: "item", id: null }); setDraft({ text: "", level: "1", weight: "100", triggers: "" }) },
              }, TEXTS.addMemory)))
            : null)),

        person?.kind === "global" ? null : h("div", { style: css.memSection },
          section("history", TEXTS.history, loadingSection === "history" ? TEXTS.loading : `${stats.history} 条`),
          h(Fold, { open: open === "history" }, open === "history" ? h("div", { style: { ...css.memBody, paddingTop: 10, display: "flex", flexDirection: "column", gap: 12 } },
            historySources === null
              ? h("div", { style: css.muted }, TEXTS.loading)
              : historySources.length === 0
                ? h("div", { style: css.muted }, TEXTS.emptyMemory)
                : historySources.map((source) => h(HistorySourceList, {
                  key: source.id,
                  person,
                  source,
                  reload,
                  onMenu: (entry, x, y) => setMenu({ entry, x, y, confirm: false }),
                })))
            : null)))
    }

    /**
     * A card grid that mounts only the rows near the viewport: memory can grow
     * to hundreds of entries without the page paying for all of them.
     */
    function VirtualGrid({ load, renderCard, columns = 2, rowHeight = 168, resetKey = "", initial = null }) {
      const [items, setItems] = useState(initial?.items || [])
      const [total, setTotal] = useState(Number(initial?.total) || 0)
      const [loading, setLoading] = useState(false)
      const [failed, setFailed] = useState("")
      const [range, setRange] = useState({ start: 0, end: 12 })
      const listRef = useRef(null)
      const loadingRef = useRef(false)
      const stateRef = useRef({ rows: 0, total: 0 })

      const fetchPage = useCallback(async (offset) => {
        if (loadingRef.current) return
        loadingRef.current = true
        setLoading(true)
        setFailed("")
        try {
          const data = await load(offset)
          setItems((previous) => (offset === 0 ? data.items : [...previous, ...data.items]))
          setTotal(Number(data.total) || 0)
        } catch (error) {
          setFailed(String(error?.message || error))
        } finally {
          loadingRef.current = false
          setLoading(false)
        }
      }, [load])

      // The list is in normal flow: the settings page itself scrolls. That is
      // one scrollbar the whole app already understands, instead of a nested
      // one that mobile WebViews refuse to hand gestures to.
      const measure = useCallback(() => {
        const node = listRef.current
        if (!node) return
        const rect = node.getBoundingClientRect()
        const viewH = window.innerHeight || 800
        const visibleTop = Math.max(0, -rect.top)
        const visibleBottom = visibleTop + viewH
        const rows = stateRef.current.rows
        const start = Math.max(0, Math.floor(visibleTop / rowHeight) - 3)
        const end = Math.min(rows, Math.ceil(visibleBottom / rowHeight) + 3)
        setRange((previous) => (previous.start === start && previous.end === end ? previous : { start, end }))
        if (visibleBottom > rows * rowHeight - 400 && stateRef.current.total > stateRef.current.loaded) fetchPage(stateRef.current.loaded)
      }, [rowHeight, fetchPage])

      useEffect(() => {
        if (initial) {
          setItems(initial.items || [])
          setTotal(Number(initial.total) || 0)
          setRange({ start: 0, end: 12 })
          return
        }
        setItems([])
        setTotal(0)
        setRange({ start: 0, end: 12 })
        fetchPage(0)
      }, [resetKey, fetchPage, initial])

      useEffect(() => {
        stateRef.current = { rows: Math.ceil(items.length / columns), total, loaded: items.length }
        measure()
      }, [items, total, columns, measure])

      useEffect(() => {
        let frame = 0
        const onScroll = () => {
          cancelAnimationFrame(frame)
          frame = requestAnimationFrame(measure)
        }
        window.addEventListener("scroll", onScroll, true)
        window.addEventListener("resize", onScroll)
        return () => {
          cancelAnimationFrame(frame)
          window.removeEventListener("scroll", onScroll, true)
          window.removeEventListener("resize", onScroll)
        }
      }, [measure])

      const rows = Math.ceil(items.length / columns)
      const blocks = []
      for (let row = 0; row < rows; row += 1) {
        if (row < range.start || row >= range.end) {
          blocks.push(h("div", { key: `gap-${row}`, style: { height: rowHeight } }))
          continue
        }
        const cards = items.slice(row * columns, row * columns + columns)
        blocks.push(h("div", { key: `row-${row}`, style: { ...css.memGrid, height: rowHeight } },
          cards.map((item, index) => renderCard(item, row * columns + index))))
      }

      return h("div", { ref: listRef, style: css.memList },
        failed ? h("div", { style: css.error }, failed) : null,
        !items.length && !failed ? h("div", { style: css.muted }, loading ? TEXTS.loading : TEXTS.emptyMemory) : null,
        blocks,
        items.length && items.length < total ? h("div", { style: css.muted }, loading ? TEXTS.loading : "") : null)
    }

    const formatSize = (bytes) => {
      const value = Number(bytes) || 0
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
      return `${(value / 1024 / 1024).toFixed(1)} MB`
    }

    const formatClock = (ts) => {
      const date = new Date((Number(ts) || 0) * 1000)
      if (Number.isNaN(date.getTime())) return ""
      return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
    }

    /**
     * Transcript as a chat: the bot on the left, the person on the right,
     * with quotes and attachment cards under the bubble they belong to.
     * Bubbles are variable height, so this list pages by scroll instead of
     * virtualising by row height.
     */
    /** Only one context menu may exist at a time. */
    let activeMenuBox = null

    function ChatList({ load, resetKey = "", initial = null, onMenu, showSender = false }) {
      const [items, setItems] = useState(initial?.items || [])
      const [total, setTotal] = useState(Number(initial?.total) || 0)
      const [loading, setLoading] = useState(false)
      const [failed, setFailed] = useState("")
      const [expired, setExpired] = useState(() => new Set())
      const listRef = useRef(null)
      const loadingRef = useRef(false)

      const fetchPage = useCallback(async (offset) => {
        if (loadingRef.current) return
        loadingRef.current = true
        setLoading(true)
        setFailed("")
        try {
          const data = await load(offset)
          setItems((previous) => (offset === 0 ? data.items : [...previous, ...data.items]))
          setTotal(Number(data.total) || 0)
        } catch (error) {
          setFailed(String(error?.message || error))
        } finally {
          loadingRef.current = false
          setLoading(false)
        }
      }, [load])

      useEffect(() => {
        if (initial) {
          setItems(initial.items || [])
          setTotal(Number(initial.total) || 0)
          return
        }
        setItems([])
        setTotal(0)
        fetchPage(0)
      }, [resetKey, fetchPage, initial])

      useEffect(() => {
        const onScroll = () => {
          const node = listRef.current
          if (!node || loadingRef.current || items.length >= total) return
          const rect = node.getBoundingClientRect()
          if (rect.bottom < (window.innerHeight || 800) + 200) fetchPage(items.length)
        }
        window.addEventListener("scroll", onScroll, true)
        window.addEventListener("resize", onScroll)
        return () => {
          window.removeEventListener("scroll", onScroll, true)
          window.removeEventListener("resize", onScroll)
        }
      }, [items.length, total, fetchPage])

      // A native listener: some host builds swallow the React contextmenu
      // event (right-click did nothing at all before this).
      useEffect(() => {
        const node = listRef.current
        if (!node || !onMenu) return undefined
        let last = { x: 0, y: 0 }
        const remember = (event) => {
          const point = event.touches?.[0] || event.changedTouches?.[0] || event
          if (Number.isFinite(point?.clientX) && Number.isFinite(point?.clientY)) last = { x: point.clientX, y: point.clientY }
        }
        const handler = (event) => {
          const target = event.target
          if (!target || typeof target.closest !== "function") return
          const hit = target.closest("[data-ouk-entry]")
          if (!hit) return
          const key = hit.getAttribute("data-ouk-entry")
          const entry = items.find((item) => historyEntryKey(item) === key)
          if (!entry) return
          event.preventDefault()
          event.stopPropagation()
          // Long-press on touch devices often reports 0,0 for contextmenu.
          const x = event.clientX || last.x
          const y = event.clientY || last.y
          onMenu(entry, x, y)
        }
        // Capture phase on the document: a host-level handler that calls
        // stopPropagation would otherwise hide the event from this node.
        const capture = (event) => {
          if (!node.contains(event.target)) return
          handler(event)
        }
        document.addEventListener("contextmenu", capture, true)
        node.addEventListener("pointerdown", remember, true)
        node.addEventListener("touchstart", remember, { capture: true, passive: true })
        return () => {
          document.removeEventListener("contextmenu", capture, true)
          node.removeEventListener("pointerdown", remember, true)
          node.removeEventListener("touchstart", remember, true)
        }
      }, [items, onMenu])

      const attachment = (file, mine) => {
        const downloadUrl = `${file.url}${file.url.includes("?") ? "&" : "?"}download=1`
        const gone = file.exists === false || expired.has(file.name)
        const markGone = () => setExpired((previous) => {
          if (previous.has(file.name)) return previous
          const next = new Set(previous)
          next.add(file.name)
          return next
        })
        const inner = file.kind === "image"
          ? h("img", {
            src: file.url,
            loading: "lazy",
            alt: file.name,
            onError: markGone,
            style: { display: "block", maxWidth: "100%", maxHeight: 180, borderRadius: 8 },
          })
          : h("div", { style: css.attachRow },
            h("span", { style: css.attachIcon }, icon(file.kind === "video" ? "M8 5l12 7-12 7V5Z" : "M6 3h9l5 5v13H6z")),
            h("span", { style: { ...css.attachName, flex: 1 } }, file.name),
            file.size ? h("span", { style: css.muted }, formatSize(file.size)) : null)
        return h("div", { key: file.name, style: css.attachCard },
          gone
            ? h("div", { style: css.attachExpired },
              h("span", null, TEXTS.expired))
            : null,
          h("a", {
            href: file.url,
            target: "_blank",
            rel: "noreferrer",
            style: { display: "block", textDecoration: "none", color: "inherit" },
          }, inner, file.kind === "video"
            ? h("span", { style: css.playOverlay }, icon("M8 5l12 7-12 7V5Z", 22))
            : null),
          gone ? null : h("a", {
            href: downloadUrl,
            download: file.name,
            style: { ...css.attachDownload, alignItems: mine ? "flex-start" : "flex-end" },
            title: TEXTS.download,
          }, icon("M12 4v10m0 0l-4-4m4 4l4-4M5 19h14")))
      }

      const bubble = (entry, index) => {
        const mine = entry.role === "me"
        const entryKey = historyEntryKey(entry) || `entry-${index}`
        return h("div", {
          key: entryKey,
          "data-ouk-entry": entryKey,
          style: { display: "flex", justifyContent: mine ? "flex-start" : "flex-end", marginBottom: 10 },
        },
          h("div", { style: { maxWidth: "80%", display: "flex", flexDirection: "column", gap: 6, alignItems: mine ? "flex-start" : "flex-end", minWidth: 0 } },
            h("div", {
              style: { ...css.bubble, ...(mine ? css.bubbleAi : css.bubbleUser) },
              onContextMenu: (event) => { event.preventDefault(); onMenu?.(entry, event.clientX, event.clientY) },
            },
              entry.quote ? h("div", { style: css.quoteBox }, `${entry.quote.author || ""}${entry.quote.author ? "：" : ""}${entry.quote.text || "（非文字消息）"}`) : null,
              entry.text ? h("div", { style: { whiteSpace: "pre-wrap", wordBreak: "break-word" } }, entry.text) : null,
              entry.sticker ? h("div", { style: css.muted }, TEXTS.sticker) : null),
            (entry.attachments || []).map((file) => attachment(file, mine)),
            h("div", { style: css.muted }, `${showSender && !mine ? `${entry.name || entry.personId || "群成员"} · ` : ""}${formatClock(entry.ts)}`)))
      }

      return h("div", { ref: listRef, style: css.chatList },
        failed ? h("div", { style: css.error }, failed) : null,
        !items.length && !failed ? h("div", { style: css.muted }, loading ? TEXTS.loading : TEXTS.emptyMemory) : null,
        items.map((entry, index) => bubble(entry, index)),
        items.length && items.length < total ? h("div", { style: css.muted }, loading ? TEXTS.loading : "") : null)
    }

    function Section(sectionProps) {
      const narrow = useNarrow()
      const [state, setState] = useState(null)
      const [error, setError] = useState("")
      const [tab, setTab] = useState("core")
      const [direction, setDirection] = useState(1)
      const [openAdapter, setOpenAdapter] = useState(false)
      const [scheduleEdit, setScheduleEdit] = useState(null)
      const [adapterBodyHeight, setAdapterBodyHeight] = useState(0)
      const adapterBodyRef = React.useRef(null)
      const tabsRef = React.useRef(null)
      const pillSeeded = React.useRef(false)
      const [pill, setPill] = useState(null)
      const [pillReady, setPillReady] = useState(false)
      const rowsRef = React.useRef(null)
      const leavingRef = React.useRef(null)
      const leavingTimer = React.useRef(null)
      const rootRef = React.useRef(null)
      React.useLayoutEffect(() => {
        setAdapterBodyHeight(openAdapter ? (adapterBodyRef.current?.scrollHeight || 0) : 0)
      }, [openAdapter])

      // Page swap copied from dsh-claude-style: the leaving page is a cropped
      // clone of the live DOM, not a re-render, so it can animate out while the
      // next page animates in without either one measuring the other.
      const scrollerOf = (node) => {
        let current = node?.parentElement || null
        while (current && current !== document.body) {
          const style = window.getComputedStyle(current)
          if (/(auto|scroll)/.test(style.overflowY)) return current
          current = current.parentElement
        }
        return null
      }

      const visibleSnapshot = (node) => {
        const clone = node.cloneNode(false)
        const scroller = scrollerOf(node)
        const rect = scroller ? scroller.getBoundingClientRect() : null
        const top = rect ? rect.top : 0
        const bottom = rect ? rect.bottom : window.innerHeight
        const kids = [...node.children]
        let first = kids.findIndex((kid) => kid.getBoundingClientRect().bottom > top)
        if (first === -1) return clone
        first = Math.max(0, first - 1)
        const nodeTop = node.getBoundingClientRect().top
        if (first > 0) {
          const spacer = document.createElement("div")
          const style = window.getComputedStyle(kids[first])
          spacer.style.height = `${kids[first].getBoundingClientRect().top - nodeTop - (parseFloat(style.marginTop) || 0)}px`
          clone.appendChild(spacer)
        }
        for (let index = first; index < kids.length; index += 1) {
          if (index > first && kids[index].getBoundingClientRect().top >= bottom) break
          clone.appendChild(kids[index].cloneNode(true))
        }
        return clone
      }

      const reducedMotion = () => {
        try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches } catch { return false }
      }

      const paintLeaving = (forward) => {
        const host = leavingRef.current
        if (!host) return undefined
        if (leavingTimer.current) clearTimeout(leavingTimer.current)
        host.replaceChildren()
        if (reducedMotion() || !rowsRef.current) return undefined
        const clone = visibleSnapshot(rowsRef.current)
        clone.removeAttribute("role")
        clone.removeAttribute("data-ouk-page-enter")
        clone.setAttribute("aria-hidden", "true")
        clone.setAttribute("inert", "")
        clone.setAttribute("data-ouk-page-leave", forward ? "forward" : "back")
        host.appendChild(clone)
        leavingTimer.current = setTimeout(() => {
          host.replaceChildren()
          leavingTimer.current = null
        }, 260)
        return undefined
      }

      useEffect(() => () => {
        if (leavingTimer.current) clearTimeout(leavingTimer.current)
      }, [])

      const navigate = (next, forward = true) => {
        paintLeaving(forward)
        setDirection(forward ? 1 : -1)
        setTab(next.tab)
        setEditor(next.editor)
      }

      const selectTab = (id) => {
        // Leaving the editor is always the reverse motion, whichever tab is
        // picked, so it reads as backing out and not as another page turn.
        if (editor) return navigate({ tab: id, editor: null }, false)
        const next = TAB_IDS.indexOf(id)
        const now = TAB_IDS.indexOf(tab)
        if (next === now) return
        navigate({ tab: id }, next > now)
      }

      const openEditor = (person) => navigate({ editor: { id: person.id, name: person.name || person.id, kind: person.kind || "user", mergedUsers: person.mergedUsers || [], tags: Array.isArray(person.tags) ? person.tags : [] }, tab }, true)
      const closeEditor = () => {
        navigate({ tab, editor: null }, false)
        load().catch(() => {})
      }

      const [persona, setPersona] = useState("")
      const [limits, setLimits] = useState("")
      const [busy, setBusy] = useState("")
      const [editor, setEditor] = useState(null)

      // The pill is measured from the live tab, then parked on it; the CSS
      // transition does the glide, so no rAF loop is needed.
      React.useLayoutEffect(() => {
        const measure = () => {
          const host = tabsRef.current
          const node = host?.querySelector(`[data-ouk-tab="${editor ? "__none__" : tab}"]`)
          if (!host || !node) return setPill(null)
          setPill({
            x: node.offsetLeft,
            y: node.offsetTop,
            w: node.offsetWidth,
            h: node.offsetHeight,
          })
          if (!pillSeeded.current) {
            pillSeeded.current = true
            // Park it on the tab first, only then enable the transition.
            requestAnimationFrame(() => setPillReady(true))
          }
        }
        measure()
        if (typeof ResizeObserver === "function" && tabsRef.current) {
          const observer = new ResizeObserver(measure)
          observer.observe(tabsRef.current)
          return () => observer.disconnect()
        }
        window.addEventListener("resize", measure)
        return () => window.removeEventListener("resize", measure)
      }, [tab, editor])


      // The plugin manager shows this section inside its own page body, whose
      // scrollbar is `overflow: hidden auto`; reserve it there too so switching
      // tabs (or plugin pages) does not shift the content sideways.
      React.useEffect(() => {
        const root = rootRef.current
        const host = root?.closest?.('[data-plugin-body], [class*="pageBody"]')
        if (!host) return undefined
        const previous = host.style.overflowY
        host.style.overflowY = "scroll"
        return () => {
          host.style.overflowY = previous
        }
      }, [])

      const [note, setNote] = useState("")
      const [clock, setClock] = useState(() => Date.now())
      useEffect(() => {
        if (!state?.pairCode) return undefined
        setClock(Date.now())
        const timer = setInterval(() => setClock(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [state?.pairCode, state?.pairCodeExpiresAt])
      const [draft, setDraft] = useState({})
      const [configDirty, setConfigDirty] = useState(false)
      const dirtyConfigRef = useRef(new Set())
      const dirtyPromptsRef = useRef({ persona: false, limits: false })
      const [merge, setMerge] = useState({})
      const [mergeError, setMergeError] = useState({})
      const [deleteConfirm, setDeleteConfirm] = useState(null)
      const [deleteMemberOpen, setDeleteMemberOpen] = useState(null)
      const [deleteNotice, setDeleteNotice] = useState("")
      const [clearCacheBusy, setClearCacheBusy] = useState(null)
      const [clearCacheNotice, setClearCacheNotice] = useState({})
      const [clearCachePending, setClearCachePending] = useState({})
      const [splitOpen, setSplitOpen] = useState(null)
      const [splitPick, setSplitPick] = useState({})

      const load = useCallback(async () => {
        try {
          const data = await call()
          if (!data.ok) throw new Error(data.error || "读取失败")
          setState(data)
          const dirtyPrompts = dirtyPromptsRef.current
          setPersona((current) => dirtyPrompts.persona ? current : (data.prompts?.persona || ""))
          setLimits((current) => dirtyPrompts.limits ? current : (data.prompts?.limits || ""))
          setDraft((current) => {
            const incoming = data.config || {}
            if (!dirtyConfigRef.current.size) return incoming
            const next = { ...incoming }
            for (const key of dirtyConfigRef.current) {
              if (key in next) next[key] = current[key]
            }
            return next
          })
          setError("")
        } catch (err) {
          setError(String(err?.message || err))
        }
      }, [])

      const updateDraft = (key, value) => {
        dirtyConfigRef.current.add(key)
        setConfigDirty(true)
        setDraft((current) => ({ ...current, [key]: value }))
      }

      const updatePrompt = (key, value) => {
        dirtyPromptsRef.current[key] = true
        if (key === "persona") setPersona(value)
        else if (key === "limits") setLimits(value)
      }

      // The plugin starts asynchronously after a restart: retry until the API
      // answers, otherwise the page would sit on an empty list until reopened.
      useEffect(() => {
        let cancelled = false
        let attempt = 0
        const tick = async () => {
          await load()
          if (cancelled) return
          attempt += 1
          if (!state && attempt < 15) setTimeout(tick, Math.min(4000, 300 + attempt * 300))
        }
        tick()
        const onFocus = () => load()
        window.addEventListener("focus", onFocus)
        return () => { cancelled = true; window.removeEventListener("focus", onFocus) }
      }, [load])

      // Adapter start/stop/failure is pushed by the core; the page refreshes
      // within a few hundred ms instead of waiting for the next poll. A slow
      // interval stays as the fallback when EventSource is unavailable.
      useEffect(() => {
        let source = null
        let timer = null
        const refresh = () => {
          clearTimeout(timer)
          timer = setTimeout(() => { load() }, 250)
        }
        try {
          source = new EventSource(`${API}?stream=1`)
          source.addEventListener("change", refresh)
          // A dropped stream reconnects by itself; the poll below covers the
          // window where a proxy refuses it.
        } catch {}
        const poll = setInterval(() => load(), 20_000)
        return () => {
          clearTimeout(timer)
          clearInterval(poll)
          try { source?.close() } catch {}
        }
      }, [load])

      const save = async (action, text, key) => {
        setBusy(key)
        try {
          const data = await call(action, { text })
          if (!data.ok) throw new Error(data.error || "保存失败")
          if (key && Object.prototype.hasOwnProperty.call(dirtyPromptsRef.current, key)) dirtyPromptsRef.current[key] = false
          setState(data.state)
          setNote(TEXTS.saved)
          setTimeout(() => setNote(""), 2000)
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const saveConfig = async () => {
        setBusy("config")
        try {
          const data = await call("saveConfig", { values: draft })
          if (!data.ok) throw new Error(data.error || "保存失败")
          dirtyConfigRef.current.clear()
          setConfigDirty(false)
          setDraft(data.state?.config || data.values || {})
          setState(data.state)
          setNote(TEXTS.saved)
          setTimeout(() => setNote(""), 2000)
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const runAction = async (action, payload) => {
        setBusy(action)
        try {
          const data = await call(action, payload)
          if (!data.ok) throw new Error(data.error || "操作失败")
          setState(data.state)
          setNote(TEXTS.saved)
          setTimeout(() => setNote(""), 2000)
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const mergePerson = async (person) => {
        const targetId = String(merge[person.id] || "").trim()
        const fail = (message) => setMergeError((current) => ({ ...current, [person.id]: message }))
        if (!targetId) return fail(TEXTS.mergeNeedId)
        if (targetId === person.id) return fail(TEXTS.mergeSelf)
        if (!(state?.people || []).some((item) => item.id === targetId)) return fail(`${TEXTS.mergeMissing} ${targetId}`)
        setBusy(`mergePeople:${person.id}`)
        setMergeError((current) => ({ ...current, [person.id]: "" }))
        try {
          const data = await call("mergePeople", { fromId: targetId, toId: person.id })
          if (!data.ok) throw new Error(data.error || TEXTS.mergeFailed)
          setState(data.state)
          setMerge((current) => ({ ...current, [person.id]: "" }))
          setNote(TEXTS.saved)
          setTimeout(() => setNote(""), 2000)
        } catch (err) {
          fail(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const splitPerson = async (person) => {
        const ids = Array.isArray(splitPick[person.id]) ? splitPick[person.id] : []
        if (!ids.length) {
          setError(TEXTS.splitNeed)
          return
        }
        setBusy(`splitPeople:${person.id}`)
        setError("")
        try {
          const data = await call("splitPeople", { personId: person.id, fromIds: ids })
          if (!data.ok) throw new Error(data.error || TEXTS.splitFailed)
          setState(data.state)
          setSplitOpen(null)
          setSplitPick((current) => {
            if (!(person.id in current)) return current
            const next = { ...current }
            delete next[person.id]
            return next
          })
          setNote(TEXTS.splitDone.replace("{n}", String((data.separated || []).length || ids.length)))
          setTimeout(() => setNote(""), 3000)
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const removePerson = async (person, scope, extra = null) => {
        setBusy("deletePerson")
        setError("")
        setDeleteNotice("")
        try {
          const data = extra
            ? await call("deletePerson", { personId: person.id, scope, confirm: true, ...extra })
            : await call("deletePerson", { personId: person.id, scope, confirm: true })
          if (!data.ok) throw new Error(data.error || TEXTS.deletePersonFailed)
          setState(data.state)
          setDeleteConfirm(null)
          setDeleteMemberOpen(null)
          setSplitOpen(null)
          setDeleteNotice(data.result?.summary || TEXTS.deletePersonDone)
        } catch (err) {
          setError(String(err?.message || err))
        } finally {
          setBusy("")
        }
      }

      const clearCacheAction = async (person, action) => {
        setClearCacheBusy(person.id)
        setError("")
        if (action === "clearCache") {
          setClearCacheNotice((current) => ({ ...current, [person.id]: TEXTS.clearCacheRunning }))
        }
        try {
          const data = await call(action, { personId: person.id })
          if (!data.ok) throw new Error(data.error || "清理失败")
          const result = data.result || {}
          setClearCacheNotice((current) => ({
            ...current,
            [person.id]: result.summary || result.error || (result.ok === false ? "清理失败" : TEXTS.clearCacheDone),
          }))
          setClearCachePending((current) => {
            const next = { ...current }
            if (action === "clearCache" && result.needsConfirm) next[person.id] = true
            else delete next[person.id]
            return next
          })
        } catch (err) {
          if (action === "clearCache") {
            setClearCacheNotice((current) => ({ ...current, [person.id]: "" }))
          }
          setError(String(err?.message || err))
        } finally {
          setClearCacheBusy(null)
        }
      }
      const clearCacheFor = (person) => clearCacheAction(person, "clearCache")
      const confirmClearCacheFor = (person) => clearCacheAction(person, "confirmClearCache")
      const cancelClearCacheFor = (person) => clearCacheAction(person, "cancelClearCache")

      const adapters = state?.adapters || []
      const people = state?.people || []
      const groups = state?.groups || []
      const globalKnowledge = {
        id: "global",
        kind: "global",
        name: TEXTS.globalKnowledge,
        memoryCount: Number(state?.knowledgeCount) || 0,
        longMemoryChars: 0,
        historyCount: 0,
      }
      const memoryTargets = [globalKnowledge, ...people, ...groups]
      const peopleTargets = [...people, ...groups]
      const conversations = state?.conversations || []
      const owner = people.find((person) => person.isOwner)

      if (error) return h("div", { style: css.wrap }, h("div", { style: { color: "var(--dsw-alias-state-error-primary)" } }, error))

      const tabButton = (id) => {
        const active = !editor && tab === id
        return h("button", {
          key: id,
          type: "button",
          role: "tab",
          "data-ouk-tab": id,
          "data-active": active ? "" : undefined,
          "aria-selected": active,
          onClick: () => selectTab(id),
        }, tabIcon(id), h("span", null, TEXTS.tabs[id]))
      }

      const catalogModels = []
      for (const group of state?.catalog?.groups || []) {
        for (const model of group.models || []) catalogModels.push({ ...model, provider: group.id, providerName: group.name })
      }
      const PERMISSION_ICONS = {
        "read-only": "M12 3 4 6v6c0 4.4 3.4 8.3 8 9 4.6-.7 8-4.6 8-9V6z",
        "workspace-write": "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z",
        "danger-full-access": "M13 2 3 14h7l-1 8 10-12h-7z",
        "auto": "M12 2l1.8 5.2L19 9l-5.2 1.8L12 16l-1.8-5.2L5 9l5.2-1.8z",
      }
      const permissionItems = (() => {
        const fromState = Array.isArray(state?.permissionOptions) ? state.permissionOptions : []
        const rows = fromState.length ? fromState : [
          { value: "read-only", label: "仅可查看" },
          { value: "workspace-write", label: "工作区内修改" },
          { value: "danger-full-access", label: "完全权限" },
        ]
        return rows
          .map((option) => ({
            id: String(option?.value ?? ""),
            label: String(option?.label || option?.name || option?.value || ""),
            badge: String(option?.badge || ""),
            description: String(option?.description || option?.descriptions?.zh || ""),
            icon: PERMISSION_ICONS[option?.value] || PERMISSION_ICONS["danger-full-access"],
          }))
          .filter((item) => item.id && item.id !== "custom")
      })()

      const permissionSelect = (value, onChange) => {
        const options = permissionItems.map((item) => ({
          id: item.id,
          label: item.badge ? `${item.label} ${item.badge}` : item.label,
          icon: h("svg", {
            width: 14, height: 14, viewBox: "0 0 24 24", fill: "none",
            stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round",
            "aria-hidden": true,
          }, h("path", { d: item.icon })),
        }))
        const current = String(value || "")
        if (current && !options.some((option) => option.id === current)) {
          options.push({ id: current, label: `${current}（不可用）` })
        }
        return h(Dropdown, {
          testId: "permission",
          current,
          options,
          placeholder: TEXTS.permissionPlaceholder,
          align: "start",
          inlineMenu: true,
          onPick: (next) => { if (next) onChange(next) },
        })
      }

      const modelKey = (provider, model) => `${provider}::${model}`
      const modelSelect = (current, onChange, includeDefault, { lowEffort = false } = {}) => {
        const options = []
        if (includeDefault) options.push({ id: "", label: TEXTS.modelDefault })
        const groups = new Map()
        for (const item of catalogModels) {
          if (!groups.has(item.provider)) {
            groups.set(item.provider, { name: item.providerName || item.provider, items: [] })
          }
          groups.get(item.provider).items.push(item)
        }
        for (const [provider, group] of groups) {
          options.push({ type: "label", id: `provider:${provider}`, text: group.name })
          for (const item of group.items) {
            const modelName = item.name || item.id
            const providerName = item.providerName || item.provider
            options.push({
              id: modelKey(item.provider, item.id),
              label: modelName,
              selectedLabel: `${modelName} · ${providerName}`,
            })
          }
        }
        return h(Dropdown, {
          testId: "model",
          current: current?.provider && current?.model ? modelKey(current.provider, current.model) : "",
          options,
          placeholder: TEXTS.modelDefault,
          align: "start",
          onPick: (value) => {
            if (!value) return onChange(null)
            const entry = catalogModels.find((item) => modelKey(item.provider, item.id) === value)
            if (!entry) return
            const [provider, model] = value.split("::")
            const efforts = entry.reasoning?.efforts || []
            const effort = lowEffort
              ? (efforts.find((item) => String(item.id).toLowerCase() === "low") || efforts.find((item) => String(item.id).toLowerCase() !== "off") || efforts[0])?.id
              : entry.reasoning?.defaultEffort
            onChange({ provider: entry.provider || provider, model: entry.id || model, ...(effort ? { reasoningEffort: effort } : {}) })
          },
        })
      }

      const effortSelect = (current, onChange, placeholder = TEXTS.effortDefault) => {
        const entry = catalogModels.find((item) => item.provider === current?.provider && item.id === current?.model)
        const efforts = entry?.reasoning?.efforts || []
        if (efforts.length === 0) return null
        return h(Dropdown, {
          testId: "effort",
          current: current?.reasoningEffort || "",
          options: [{ id: "", label: placeholder }, ...efforts.map((effort) => ({ id: effort.id, label: effort.name }))],
          placeholder: placeholder,
          align: "end",
          onPick: (value) => onChange({ ...current, reasoningEffort: value }),
        })
      }

      const modelPicker = (current, onChange, { lowEffort = false } = {}) => {
        const effort = effortSelect(current, onChange, lowEffort ? TEXTS.effortLowest : TEXTS.effortDefault)
        return h("div", {
          style: {
            display: "flex", gap: 10, minWidth: 0,
            flexDirection: narrow ? "column" : "row",
            alignItems: narrow ? "stretch" : "flex-end",
          },
        },
          h("div", { style: { display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: narrow ? "0 0 auto" : "1 1 200px" } },
            h("span", { style: css.label }, TEXTS.modelPick),
            modelSelect(current, onChange, true, { lowEffort })),
          effort
            ? h("div", { style: { display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: narrow ? "0 0 auto" : "0 1 140px" } },
              h("span", { style: css.label }, TEXTS.effort),
              effort)
            : null)
      }

      const agentPresets = state?.agentPresets || { available: false, options: [] }
      const agentPresetOptions = [{ id: "", label: TEXTS.agentPresetDefault }]
      for (const preset of agentPresets.options || []) {
        agentPresetOptions.push({ id: preset.id, label: preset.name })
      }
      const filterPresetOptions = [{ id: "", label: TEXTS.filterPresetNone }, ...(agentPresets.options || []).map((preset) => ({ id: preset.id, label: preset.name }))]
      const filterPresetPicker = (current, settingKey, label) => {
        const options = [...filterPresetOptions]
        if (current && !options.some((preset) => preset.id === current)) options.push({ id: current, label: `${current}（不可用）` })
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: "0 1 180px" } },
          h("span", { style: css.label }, label),
          h(Dropdown, {
            testId: `agent-preset-${settingKey}`,
            current: current || "",
            options,
            placeholder: TEXTS.filterPresetNone,
            align: "start",
            onPick: (value) => runAction("saveConfig", { values: { [settingKey]: value || "" } }),
          }))
      }
      const currentAgentPreset = state?.agentPreset || ""
      if (currentAgentPreset && !(agentPresets.options || []).some((preset) => preset.id === currentAgentPreset)) {
        agentPresetOptions.push({ id: currentAgentPreset, label: `${currentAgentPreset}（不可用）` })
      }
      const agentPresetHint = agentPresets.available === false
        ? (agentPresets.error || TEXTS.agentPresetUnavailable)
        : TEXTS.agentPresetHint

      const pairLeft = state?.pairCode
        ? Math.max(0, Math.ceil((Number(state.pairCodeExpiresAt || 0) - clock) / 1000))
        : 0
      const settingCategories = Array.isArray(state?.settingCategories) && state.settingCategories.length
        ? state.settingCategories
        : [
          { id: "basic", label: "基础" },
          { id: "memory", label: "记忆参数" },
          { id: "evolve", label: "自我进化参数" },
          { id: "group", label: "群聊" },
          { id: "agent", label: "子智能体" },
          { id: "retry", label: "适配器重试" },
        ]
      const visibleSettings = (state?.settings || []).filter((field) => !field.hidden)
      const settingField = (field) => h("div", {
        key: field.key,
        style: narrow ? { ...css.row, flexDirection: "column", alignItems: "stretch", gap: 6 } : css.row,
      },
        h("span", { style: css.label }, field.label),
        field.key === "friendPermissions" || field.key === "ownerPermissions"
          ? permissionSelect(draft[field.key] || field.fallback || "read-only", (next) => updateDraft(field.key, next))
          : field.kind === "bool"
            ? h(Toggle, { checked: Boolean(draft[field.key]), label: field.label, onChange: (next) => updateDraft(field.key, next) })
            : h(TextField, {
              type: field.kind === "number" ? "number" : "text",
              value: draft[field.key] ?? "",
              min: field.min,
              max: field.max,
              style: narrow ? { width: "100%", textAlign: "left" } : undefined,
              onChange: (event) => updateDraft(field.key, event.target.value),
            }))
      const core = h("div", { style: css.wrap },
        h(FoldCard, { title: TEXTS.coreStatusTitle, hint: TEXTS.coreStatusHint, testId: "core-status" },
          h("div", { style: css.row },
            h("span", { style: { ...css.label, flex: 1 } }, TEXTS.masterSwitch),
            h(Toggle, {
              checked: state ? state.enabled !== false : true,
              disabled: busy === "enabled",
              label: TEXTS.masterSwitch,
              onChange: async (next) => {
                setBusy("enabled")
                try {
                  await call("setEnabled", { enabled: next === true || next?.target?.checked === true })
                  await load()
                } catch (err) {
                  setError(String(err?.message || err))
                } finally {
                  setBusy("")
                }
              },
            })),
          h("div", { style: css.muted }, TEXTS.masterSwitchHint),
          h("div", { style: css.row }, h("span", { style: css.label }, TEXTS.status), h("span", { style: css.value }, !state ? "…" : state.enabled === false ? TEXTS.paused : state.running ? TEXTS.running : TEXTS.stopped)),
          h("div", { style: css.row }, h("span", { style: css.label }, TEXTS.dataDir), h("span", { style: css.value }, state?.root || "…")),
          h("div", { style: css.row }, h("span", { style: css.label }, TEXTS.owner), h("span", { style: css.value }, owner ? `${owner.name || owner.id} · ${(owner.identities || []).map((item) => item.address).join(" / ")}` : TEXTS.unbound)),
          state?.pairCode && pairLeft > 0
            ? h(React.Fragment, null,
              h("div", { style: css.row },
                h("span", { style: css.label }, TEXTS.pairCode),
                h("span", { style: { display: "flex", gap: 8, alignItems: "center" } },
                  h("span", { style: { ...css.value, fontFamily: "var(--ds-font-family-code)", letterSpacing: "2px" } }, state.pairCode),
                  h("span", { style: css.muted }, TEXTS.pairCodeLeft.replace("{n}", String(pairLeft))),
                  h(Button, {
                    variant: "outline",
                    size: "sm",
                    onClick: async () => {
                      try {
                        await navigator.clipboard?.writeText(state.pairCode)
                        setNote(TEXTS.pairCodeCopied)
                      } catch {
                        setNote(state.pairCode)
                      }
                    },
                  }, TEXTS.pairCodeCopy))),
              h("div", { style: css.muted }, TEXTS.pairCodeHint))
            : null,
          h("div", { style: css.row }, h("span", { style: css.label }, TEXTS.people), h("span", { style: css.value }, String(people.length))),
          h("div", { style: css.row }, h("span", { style: css.label }, TEXTS.conversations), h("span", { style: css.value }, String(conversations.length))),
          h("div", { style: { display: "flex", gap: 8, alignItems: "center", marginTop: 4 } },
            h(Button, {
              variant: "outline",
              size: "sm",
              disabled: busy === "tidySessions",
              onClick: async () => {
                setBusy("tidySessions")
                try {
                  const data = await call("tidySessions", {})
                  if (!data.ok) throw new Error(data.error || "整理失败")
                  setState(data.state)
                  const archived = Number(data.result?.archived) || 0
                  setNote(TEXTS.tidyDone.replace("{n}", String(archived)))
                  setTimeout(() => setNote(""), 3000)
                } catch (err) {
                  setError(String(err?.message || err))
                } finally {
                  setBusy("")
                }
              },
            }, TEXTS.tidy),
            h("span", { style: css.muted }, TEXTS.tidyHint)),
          h("div", { style: { display: "flex", gap: 8, alignItems: "center", marginTop: 4, flexWrap: "wrap" } },
            h(Button, {
              variant: "outline",
              size: "sm",
              disabled: busy === "installSkill",
              onClick: async () => {
                setBusy("installSkill")
                try {
                  const data = await call("installSkill", {})
                  if (!data.ok) throw new Error(data.error || "安装失败")
                  setState(data.state)
                  setNote(TEXTS.skillDone.replace("{path}", data.path))
                  setTimeout(() => setNote(""), 3000)
                } catch (err) {
                  setError(String(err?.message || err))
                } finally {
                  setBusy("")
                }
              },
            }, TEXTS.skillInstall),
            h("span", { style: css.muted }, state?.skill?.installed ? TEXTS.skillInstalled : TEXTS.skillHint))),
        h(FoldCard, { title: TEXTS.evolveTitle, hint: TEXTS.evolveHint, testId: "core-evolve" },
          h("div", { style: css.row },
            h("span", { style: css.label }, TEXTS.evolveCalls),
            h("span", { style: css.value }, `${Number(state?.evolve?.callsToday) || 0} / ${Number(state?.evolve?.dailyCalls) || 0}`)),
          h("div", { style: css.row },
            h("span", { style: css.label }, TEXTS.evolveRules),
            h("span", { style: css.value }, String((state?.evolve?.rules || []).length))),
          (state?.evolve?.rules || []).length
            ? h("div", { style: { ...css.muted, whiteSpace: "pre-wrap", wordBreak: "break-word" } }, state.evolve.rules.join("\n"))
            : h("div", { style: css.muted }, TEXTS.evolveRulesEmpty),
          (state?.evolve?.people || []).length
            ? h("div", { style: { ...css.subTitle, marginTop: 4 } }, TEXTS.evolvePeople)
            : null,
          ...(state?.evolve?.people || []).map((person) => h("div", {
            key: person.id,
            style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "10px 0", borderTop: "1px solid var(--dsw-alias-border-l1)", minWidth: 0 },
          },
            h("div", { style: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: "1 1 130px" } },
              h("span", { style: { ...css.value, fontWeight: 500, overflowWrap: "anywhere" } }, person.name || person.id),
              h("span", { style: css.muted }, person.result?.at
                ? TEXTS.evolveLast.replace("{time}", new Date(person.result.at).toLocaleTimeString()).replace("{n}", String(person.result.applied || 0))
                : TEXTS.evolveNever)),
            h("div", { style: { display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" } },
              h(Button, {
                variant: "outline",
                size: "sm",
                disabled: busy === `evolve-reflect:${person.id}`,
                onClick: async () => {
                  setBusy(`evolve-reflect:${person.id}`)
                  try {
                    const data = await call("runEvolve", { kind: "reflect", personId: person.id })
                    if (!data.ok) throw new Error(data.error || "反思失败")
                    setState(data.state)
                    setNote(TEXTS.evolveDone)
                  } catch (err) {
                    setError(String(err?.message || err))
                  } finally {
                    setBusy("")
                  }
                },
              }, TEXTS.evolveReflect),
              h(Button, {
                variant: "outline",
                size: "sm",
                disabled: busy === `evolve-consolidate:${person.id}`,
                onClick: async () => {
                  setBusy(`evolve-consolidate:${person.id}`)
                  try {
                    const data = await call("runEvolve", { kind: "consolidate", personId: person.id })
                    if (!data.ok) throw new Error(data.error || "整理失败")
                    setState(data.state)
                    setNote(TEXTS.evolveDone)
                  } catch (err) {
                    setError(String(err?.message || err))
                  } finally {
                    setBusy("")
                  }
                },
              }, TEXTS.evolveConsolidate)))),
          h("div", { style: { ...css.subTitle, marginTop: 4 } }, TEXTS.evolveDrafts),
          (state?.evolve?.drafts || []).length
            ? h(React.Fragment, null,
              ...state.evolve.drafts.map((draft) => h("div", {
                key: draft.id,
                style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "10px 0", borderTop: "1px solid var(--dsw-alias-border-l1)", minWidth: 0 },
              },
                h("div", { style: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: "1 1 160px" } },
                  h("span", { style: { ...css.value, fontWeight: 500, overflowWrap: "anywhere" } }, draft.name || draft.slug),
                  draft.description ? h("span", { style: css.muted }, draft.description) : null),
                draft.status === "draft" && draft.owner
                  ? h(Button, {
                    variant: "outline",
                    size: "sm",
                    disabled: busy === `promote:${draft.id}`,
                    onClick: async () => {
                      setBusy(`promote:${draft.id}`)
                      try {
                        const data = await call("promoteSkill", { id: draft.id })
                        if (!data.ok) throw new Error(data.error || "提升失败")
                        setState(data.state)
                        setNote(TEXTS.evolveDone)
                      } catch (err) {
                        setError(String(err?.message || err))
                      } finally {
                        setBusy("")
                      }
                    },
                  }, TEXTS.evolvePromote)
                  : null)))
            : h("div", { style: css.muted }, TEXTS.evolveDraftsEmpty)),
        h(FoldCard, { title: TEXTS.model, testId: "core-model" },
          modelPicker(state?.defaults?.model, (next) => runAction("saveConfig", {
            values: { chatProvider: next?.provider || "", chatModel: next?.model || "", chatEffort: next?.reasoningEffort || "" },
          })),
          h("div", { style: { display: "flex", flexDirection: "column", gap: 4, marginTop: 10, minWidth: 0 } },
            h("span", { style: css.label }, TEXTS.agentPreset),
            h(Dropdown, {
              testId: "agent-preset",
              current: state?.agentPreset || "",
              options: agentPresetOptions,
              placeholder: TEXTS.agentPresetDefault,
              align: "start",
              onPick: (value) => runAction("saveConfig", { values: { agentPreset: value || "" } }),
            })),
          h("div", { style: { ...css.muted, marginTop: 4 } }, agentPresetHint)),
        h(FoldCard, { title: TEXTS.utility, hint: TEXTS.utilityHint, testId: "core-utility" },
          h("div", { style: { display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" } },
            modelPicker(state?.defaults?.utility, (next) => runAction("setUtility", { selection: next })),
            filterPresetPicker(state?.utilityPreset, "utilityPreset", TEXTS.utilityPreset)),
          h("div", { style: { ...css.muted, marginTop: 4 } }, TEXTS.filterPresetHint)),
        h(FoldCard, { title: TEXTS.prefilter, hint: TEXTS.prefilterHint, testId: "core-prefilter" },
          h("div", { style: { display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" } },
            modelPicker(state?.defaults?.prefilter, (next) => runAction("setPrefilter", { selection: next }), { lowEffort: true }),
            filterPresetPicker(state?.prefilterPreset, "prefilterPreset", TEXTS.prefilterPreset)),
          h("div", { style: { ...css.muted, marginTop: 4 } }, TEXTS.filterPresetHint)),
        h("div", { style: { ...css.sectionTitle, marginTop: 4 } }, TEXTS.settings),
        h("div", { style: css.muted }, TEXTS.settingsHint),
        ...settingCategories.map((category) => {
          const fields = visibleSettings.filter((field) => (field.category || "basic") === category.id)
          if (!fields.length) return null
          return h(FoldCard, { key: category.id, title: category.label, testId: `settings-${category.id}` }, fields.map(settingField))
        }),
        h(Button, { variant: "primary", size: "sm", disabled: busy === "config", onClick: saveConfig }, busy === "config" ? TEXTS.saving : TEXTS.save),
        configDirty ? h("span", { style: css.muted }, TEXTS.unsaved) : null,
        h("div", { style: css.muted }, TEXTS.adaptersHint))

      const english = state?.personaEnglish || null
      const translatePercent = Math.max(0, Math.min(100, Math.round((Number(english?.progress?.percent) || 0) * 100)))
      const translateStatus = english?.translating
        ? (english?.progress ? `${TEXTS.translatingPrompts} ${translatePercent}%` : TEXTS.translatingPrompts)
        : english?.error ? TEXTS.translateError.replace("{error}", english.error)
          : english && (english.needsEnglish || english.needsLimitsEnglish) ? TEXTS.translateNeeded
            : TEXTS.translateReady
      const prompts = h("div", { style: css.wrap },
        h("div", { style: css.label }, TEXTS.persona),
        h("textarea", { className: "ouk-textarea", value: persona, spellCheck: false, onChange: (event) => updatePrompt("persona", event.target.value) }),
        h(Button, { variant: "primary", size: "sm", disabled: busy === "persona", onClick: () => save("savePersona", persona, "persona") }, busy === "persona" ? TEXTS.saving : TEXTS.save),
        state?.paths?.persona ? h("div", { style: css.muted }, state.paths.persona) : null,
        h("div", { style: css.label }, TEXTS.limits),
        h("textarea", { className: "ouk-textarea", style: { minHeight: 100 }, value: limits, spellCheck: false, onChange: (event) => updatePrompt("limits", event.target.value) }),
        h(Button, { variant: "primary", size: "sm", disabled: busy === "limits", onClick: () => save("saveLimits", limits, "limits") }, busy === "limits" ? TEXTS.saving : TEXTS.save),
        state?.paths?.limits ? h("div", { style: css.muted }, state.paths.limits) : null,
        h("div", { style: css.card },
          h("div", { style: css.row },
            h("span", { style: { ...css.label, flex: 1 } }, TEXTS.translatePrompts),
            h(Button, {
              variant: "outline",
              size: "sm",
              disabled: busy === "translate" || Boolean(english?.translating),
              onClick: async () => {
                setBusy("translate")
                try {
                  const data = await call("translatePrompts", { force: true })
                  if (!data.ok) throw new Error(data.error || "翻译失败")
                  await load()
                } catch (err) {
                  setError(String(err?.message || err))
                } finally {
                  setBusy("")
                }
              },
            }, english?.translating ? TEXTS.translatingPrompts : TEXTS.translatePrompts)),
          english?.translating && english?.progress
            ? h("div", {
              "aria-label": TEXTS.translatingPrompts,
              style: { height: 6, marginTop: 6, borderRadius: 999, overflow: "hidden", background: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,.2))" },
            }, h("div", {
              style: { height: "100%", width: `${translatePercent}%`, background: "var(--dsw-alias-brand-primary, #4f7cff)", transition: "width .2s ease" },
            }))
            : null,
          h("div", { style: css.muted }, translateStatus)))

      const memory = h("div", { style: css.wrap },
        h("div", { style: css.muted }, TEXTS.memoryHint),
        memoryTargets.length === 0 ? h("div", { style: css.muted }, TEXTS.empty) : memoryTargets.map((person) => h("div", { key: person.id, style: css.card },
          h("div", { style: { ...css.row, borderBottom: "none", flexWrap: "wrap", rowGap: 6, alignItems: "center", flexDirection: narrow ? "column" : "row" } },
            h("span", { style: { ...css.value, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", width: narrow ? "100%" : undefined }, title: memoryLabel(person) }, memoryLabel(person)),
            h("span", { style: { ...css.muted, marginLeft: narrow ? 0 : "auto" } }, person.kind === "global"
              ? `${person.memoryCount || 0} 条知识`
              : `${person.memoryCount || 0} 条条目 · 长期 ${person.longMemoryChars || 0} 字`),
            Array.isArray(person.tags) && person.tags.length
              ? h("span", { style: { ...css.muted, marginLeft: narrow ? 0 : 10 } }, person.tags.slice(0, 6).join(" · "))
              : null,
            h("span", { style: { marginLeft: narrow ? 0 : 10 } }, h(Button, { variant: "outline", size: "sm", onClick: () => openEditor(person) }, TEXTS.edit))))))

      const scheduleLabel = (entry) => {
        const at = new Date(Number(entry.at) || 0)
        const pad = (value) => String(value).padStart(2, "0")
        const when = `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
        const repeat = entry.everySeconds ? TEXTS.scheduleEvery.replace("{n}", String(Math.round(entry.everySeconds / 60))) : TEXTS.scheduleOnce
        return { when, repeat }
      }
      const schedules = state?.schedules || []
      const localInput = (ms) => {
        const at = new Date(Number(ms) || Date.now())
        const pad = (value) => String(value).padStart(2, "0")
        return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`
      }
      const conversationOptions = conversations || []
      const openSchedule = (entry) => setScheduleEdit(entry
        ? {
          id: entry.id,
          conversationKey: entry.conversationKey,
          at: localInput(entry.at),
          everySeconds: entry.everySeconds ? String(Math.round(entry.everySeconds / 60)) : "",
          text: entry.text || "",
        }
        : { id: "", conversationKey: conversationOptions[0]?.key || "", at: localInput(Date.now() + 60 * 60_000), everySeconds: "", text: "" })
      const saveSchedule = async () => {
        if (!scheduleEdit) return
        setError("")
        try {
          const when = new Date(scheduleEdit.at)
          if (!scheduleEdit.at || Number.isNaN(when.getTime())) throw new Error("选一个时间")
          const result = await call("saveSchedule", {
            id: scheduleEdit.id || undefined,
            conversationKey: scheduleEdit.conversationKey,
            at: when.toISOString(),
            everySeconds: scheduleEdit.everySeconds === "" ? null : Number(scheduleEdit.everySeconds) * 60,
            text: scheduleEdit.text,
          })
          if (!result.ok) throw new Error(result.error || "保存失败")
          setState(result.state || state)
          setScheduleEdit(null)
        } catch (err) {
          setError(String(err?.message || err))
        }
      }
      const scheduleIssues = (() => {
        if (!scheduleEdit) return []
        const issues = []
        const key = String(scheduleEdit.conversationKey || "")
        if (!key || !conversationOptions.some((item) => item.key === key)) issues.push("先选中要给哪个会话")
        const at = String(scheduleEdit.at || "")
        if (!at) issues.push("选一个时间")
        else {
          const when = new Date(at)
          if (Number.isNaN(when.getTime())) issues.push("时间格式看不懂")
          else if (when.getTime() <= Date.now()) issues.push("这个时间已经过去了")
        }
        const repeat = String(scheduleEdit.everySeconds ?? "").trim()
        if (repeat !== "") {
          const minutes = Number(repeat)
          if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525600) issues.push("重复间隔必须是 1 分钟以上的整数分钟")
        }
        const text = String(scheduleEdit.text || "").trim()
        if (!text) issues.push("内容不能为空")
        else if (text.length > 1000) issues.push("内容不能超过 1000 字")
        return issues
      })()
      const scheduleDialog = scheduleEdit
        ? h("div", { style: css.modalBackdrop, onClick: () => setScheduleEdit(null) },
          h("div", { style: css.modalPanel, onClick: (event) => event.stopPropagation() },
            h("div", { style: { ...css.label, fontSize: 15 } }, scheduleEdit.id ? TEXTS.scheduleEditTitle : TEXTS.scheduleAddTitle),
            h("div", { style: css.label }, TEXTS.scheduleTarget),
            h("select", {
              className: "ouk-select",
              value: scheduleEdit.conversationKey,
              onChange: (event) => setScheduleEdit({ ...scheduleEdit, conversationKey: event.target.value }),
            }, conversationOptions.length === 0
              ? h("option", { value: "" }, TEXTS.scheduleNoTarget)
              : conversationOptions.map((item) => h("option", { key: item.key, value: item.key },
                item.personName ? `${item.personName} · ${item.chatName || item.chatId}` : (item.chatName || item.chatId)))),
            h("div", { style: css.label }, TEXTS.scheduleTime),
            h("input", {
              className: "ouk-select",
              type: "datetime-local",
              value: scheduleEdit.at,
              onChange: (event) => setScheduleEdit({ ...scheduleEdit, at: event.target.value }),
            }),
            h("div", { style: css.label }, TEXTS.scheduleRepeat),
            h(TextField, {
              type: "number",
              min: 0,
              value: scheduleEdit.everySeconds,
              onChange: (event) => setScheduleEdit({ ...scheduleEdit, everySeconds: event.target.value }),
            }),
            h("div", { style: css.label }, TEXTS.scheduleContent),
            h("textarea", {
              className: "ouk-textarea",
              value: scheduleEdit.text,
              onChange: (event) => setScheduleEdit({ ...scheduleEdit, text: event.target.value }),
            }),
            scheduleIssues.length ? h("div", { style: css.error, role: "alert" }, scheduleIssues[0]) : null,
            h("div", { style: { display: "flex", justifyContent: "flex-end", gap: 8 } },
              h(Button, { variant: "outline", size: "sm", onClick: () => setScheduleEdit(null) }, TEXTS.cancel),
              h(Button, { variant: "primary", size: "sm", disabled: scheduleIssues.length > 0, onClick: saveSchedule }, TEXTS.scheduleSave))))
        : null
      const time = h("div", { style: css.wrap },
        h("div", { style: css.muted }, TEXTS.timeHint),
        h("div", { style: { marginTop: 10 } },
          h(Button, { variant: "outline", size: "sm", disabled: conversationOptions.length === 0, onClick: () => openSchedule(null) }, TEXTS.scheduleAdd)),
        conversationOptions.length === 0 ? h("div", { style: css.muted }, TEXTS.scheduleNoConversation) : null,
        h("div", { style: { ...css.label, marginTop: 14, marginBottom: 6 } }, `${TEXTS.schedules} · ${(schedules || []).length}`),
        (schedules || []).length === 0
          ? h("div", { style: css.muted }, TEXTS.schedulesEmpty)
          : (schedules || []).map((entry) => {
            const { when, repeat } = scheduleLabel(entry)
            return h("div", { key: entry.id, style: css.card },
              h("div", { style: { ...css.row, alignItems: narrow ? "flex-start" : "center", flexWrap: "wrap", rowGap: 6 } },
                h("span", { style: css.label }, when),
                h("span", { style: css.badge }, repeat),
                h("span", { style: { ...css.value, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                  entry.personName && entry.personName !== entry.chatName ? `${entry.personName} · ${entry.chatName}` : (entry.chatName || TEXTS.scheduleNoTarget)),
                h(Button, { variant: "outline", size: "sm", onClick: () => openSchedule(entry) }, TEXTS.scheduleEdit),
                h(Button, {
                  variant: "outline", size: "sm",
                  onClick: () => runAction("cancelSchedule", { id: entry.id }).catch((error) => setError?.(String(error?.message || error))),
                }, TEXTS.scheduleCancel)),
              h("div", { style: css.muted }, entry.text))
          }))

      const peopleTab = h("div", { style: css.wrap },
        h("div", { style: css.muted }, TEXTS.peopleHint),
        h("div", { style: css.muted }, TEXTS.clearCacheHint),
        deleteNotice ? h("div", { style: css.muted, role: "status" }, deleteNotice) : null,
        peopleTargets.length === 0 ? h("div", { style: css.muted }, TEXTS.empty) : peopleTargets.map((person) => {
          const isGroup = person.kind === "group"
          const merged = isGroup ? [] : (person.mergedUsers || [])
          const target = merge[person.id] || ""
          const armed = deleteConfirm === person.id
          const splitPanelOpen = !isGroup && splitOpen === person.id
          const selectedSplit = Array.isArray(splitPick[person.id]) ? splitPick[person.id] : []
          const toggleSplit = (id) => setSplitPick((current) => {
            const currentIds = Array.isArray(current[person.id]) ? current[person.id] : []
            return {
              ...current,
              [person.id]: currentIds.includes(id) ? currentIds.filter((item) => item !== id) : [...currentIds, id],
            }
          })
          const deleteControl = armed ? null : h(Button, {
            variant: "outline", size: "sm", disabled: busy === "deletePerson",
            onClick: () => { setDeleteMemberOpen(null); setDeleteNotice(""); setDeleteConfirm(person.id) },
          }, TEXTS.delete)
          const deletePanel = isGroup
            ? h("div", { style: { display: "flex", flexDirection: narrow ? "column" : "row", gap: 8, alignItems: narrow ? "stretch" : "center", flexWrap: "wrap" } },
              h("div", { style: { ...css.muted, flex: 1, minWidth: 0 } }, TEXTS.deleteGroupConfirm),
              h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap", flexDirection: narrow ? "column" : "row" } },
                h(Button, { variant: "primary", size: "sm", disabled: busy === "deletePerson", onClick: () => removePerson(person, "all") }, TEXTS.deleteGroup),
                h(Button, { variant: "outline", size: "sm", disabled: busy === "deletePerson", onClick: () => setDeleteConfirm(null) }, TEXTS.cancel)))
            : merged.length
              ? deleteMemberOpen === person.id
                ? h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
                  h("div", { style: css.muted }, TEXTS.deleteMemberPick),
                  h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap", flexDirection: narrow ? "column" : "row" } },
                    [{ id: person.id, name: person.name, current: true }, ...merged].map((entry) => h(Button, {
                      key: entry.id,
                      variant: "outline",
                      size: "sm",
                      disabled: busy === "deletePerson",
                      onClick: () => removePerson(person, "all", { memberId: entry.id }),
                    }, entry.current ? `${entry.name || entry.id}（${TEXTS.deleteMemberCurrent}）` : (entry.name || entry.id))),
                    h(Button, { variant: "outline", size: "sm", disabled: busy === "deletePerson", onClick: () => setDeleteMemberOpen(null) }, TEXTS.deleteBack),
                    h(Button, { variant: "outline", size: "sm", disabled: busy === "deletePerson", onClick: () => { setDeleteMemberOpen(null); setDeleteConfirm(null) } }, TEXTS.cancel)))
                : h("div", { style: { display: "flex", flexDirection: narrow ? "column" : "row", gap: 8, alignItems: narrow ? "stretch" : "center", flexWrap: "wrap" } },
                  h("div", { style: { ...css.muted, flex: 1, minWidth: 0 } }, TEXTS.deleteMergedConfirm),
                  h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap", flexDirection: narrow ? "column" : "row" } },
                    h(Button, { variant: "outline", size: "sm", disabled: busy === "deletePerson", onClick: () => setDeleteMemberOpen(person.id) }, TEXTS.deleteMergedOne),
                    h(Button, { variant: "primary", size: "sm", disabled: busy === "deletePerson", onClick: () => removePerson(person, "all", { mergeScope: "group" }) }, TEXTS.deleteMergedGroup),
                    h(Button, { variant: "outline", size: "sm", disabled: busy === "deletePerson", onClick: () => setDeleteConfirm(null) }, TEXTS.cancel)))
              : h("div", { style: { display: "flex", flexDirection: narrow ? "column" : "row", gap: 8, alignItems: narrow ? "stretch" : "center", flexWrap: "wrap" } },
                h("div", { style: { ...css.muted, flex: 1, minWidth: 0 } }, person.isOwner ? TEXTS.deletePersonOwner : TEXTS.deletePersonConfirm),
                h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap", flexDirection: narrow ? "column" : "row" } },
                  (person.identities || []).length
                    ? h(Button, { variant: "outline", size: "sm", disabled: busy === "deletePerson", onClick: () => removePerson(person, "adapter") }, TEXTS.deleteAdapterOnly)
                    : h("span", { style: css.muted }, TEXTS.deletePersonNoIdentity),
                  h(Button, { variant: "primary", size: "sm", disabled: busy === "deletePerson", onClick: () => removePerson(person, "all") }, TEXTS.deleteBoth),
                  h(Button, { variant: "outline", size: "sm", disabled: busy === "deletePerson", onClick: () => setDeleteConfirm(null) }, TEXTS.cancel)))
          return h("div", { key: person.id, style: css.card },
            h("div", { style: { ...css.row, borderBottom: "none", flexWrap: "wrap", rowGap: 6, alignItems: "center" } },
              h("span", { style: { ...css.value, minWidth: 0, overflowWrap: "anywhere" } }, peopleLabel(person)),
              isGroup ? null : person.isOwner ? null : h(Button, {
                variant: "outline", size: "sm", disabled: busy === "setOwner",
                onClick: () => runAction("setOwner", { personId: person.id }),
              }, TEXTS.setOwner),
              isGroup ? deleteControl : person.isOwner ? null : deleteControl),
            armed ? deletePanel : null,
            clearCachePending[person.id]
              ? h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                h(Button, {
                  variant: "primary", size: "sm",
                  disabled: clearCacheBusy !== null,
                  onClick: () => confirmClearCacheFor(person),
                }, clearCacheBusy === person.id ? TEXTS.clearCacheRunning : TEXTS.clearCacheConfirm),
                h(Button, {
                  variant: "outline", size: "sm",
                  disabled: clearCacheBusy !== null,
                  onClick: () => cancelClearCacheFor(person),
                }, TEXTS.cancel))
              : h(Button, {
                variant: "outline", size: "sm",
                disabled: clearCacheBusy !== null,
                onClick: () => clearCacheFor(person),
              }, clearCacheBusy === person.id ? TEXTS.clearCacheRunning : TEXTS.clearCache),
            clearCacheNotice[person.id] ? h("div", { role: "status", style: { ...css.muted, whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, clearCacheNotice[person.id]) : null,
            h("div", { style: { ...css.muted, overflowWrap: "anywhere" } }, `${TEXTS.personId}：${person.id}`),
            isGroup ? h("div", { style: css.muted }, `群成员：${person.members || 0} 人`) : (person.identities || []).map((identity) => h("div", { key: `${identity.adapterId}:${identity.address}`, style: css.muted }, `${identity.adapterId} · ${identity.address}`)),
            merged.length ? h("div", { style: { ...css.muted, overflowWrap: "anywhere" } }, `合并用户：${merged.map((item) => item.name || item.id).join(" · ")}`) : null,
            (conversations.filter((item) => item.personId === person.id).length
              ? h("div", { style: css.muted }, conversations.filter((item) => item.personId === person.id)
                .map((item) => `${item.sessionId ? "会话 " + String(item.sessionId).slice(0, 8) : "还没有会话"} · ${item.turns} ${TEXTS.turns}`).join(" / "))
              : null),
            !isGroup && merged.length
              ? h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
                h("div", null,
                  h(Button, {
                    variant: "outline", size: "sm", disabled: busy === `splitPeople:${person.id}`,
                    onClick: () => {
                      setDeleteConfirm(null)
                      setDeleteMemberOpen(null)
                      if (splitPanelOpen) setSplitOpen(null)
                      else {
                        setSplitOpen(person.id)
                        setSplitPick((current) => ({ ...current, [person.id]: Array.isArray(current[person.id]) ? current[person.id] : [] }))
                      }
                    },
                  }, TEXTS.split)),
                splitPanelOpen
                  ? h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
                    h("div", { style: css.muted }, TEXTS.splitHint),
                    merged.map((item) => h("label", { key: item.id, style: { display: "flex", alignItems: "center", gap: 6 } },
                      h("input", {
                        type: "checkbox",
                        checked: selectedSplit.includes(item.id),
                        onChange: () => toggleSplit(item.id),
                      }),
                      h("span", { style: { overflowWrap: "anywhere" } }, `${item.name || item.id} · ${item.id}`))),
                    h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap", flexDirection: narrow ? "column" : "row" } },
                      h(Button, {
                        variant: "primary", size: "sm",
                        disabled: busy === `splitPeople:${person.id}` || selectedSplit.length === 0,
                        onClick: () => splitPerson(person),
                      }, TEXTS.splitConfirm),
                      h(Button, { variant: "outline", size: "sm", disabled: busy === `splitPeople:${person.id}`, onClick: () => setSplitOpen(null) }, TEXTS.cancel)))
                  : null)
              : null,
            isGroup ? null : h("div", { style: css.muted }, TEXTS.merge),
            isGroup ? null : h("div", { style: css.muted }, TEXTS.mergeHint),
            isGroup ? null : h("div", { style: { display: "flex", gap: 6, alignItems: "stretch", flexWrap: "wrap", flexDirection: narrow ? "column" : "row" } },
              h(TextField, { style: narrow ? { width: "100%" } : undefined, placeholder: TEXTS.mergeTargetId, value: target, onChange: (event) => {
                setMerge({ ...merge, [person.id]: event.target.value })
                if (mergeError[person.id]) setMergeError({ ...mergeError, [person.id]: "" })
              } }),
              h(Button, { variant: "outline", size: "sm", disabled: busy === `mergePeople:${person.id}`, onClick: () => mergePerson(person) }, TEXTS.merge)),
            !isGroup && mergeError[person.id] ? h("div", { style: css.error, role: "alert" }, mergeError[person.id]) : null)
        }))

      const adapterTree = (() => {
        try { return sectionProps?.renderSlot?.("ouk.settings.tab") || null } catch { return null }
      })()
      const adapterList = adapters.length === 0
        ? h("div", { style: css.muted }, TEXTS.adapterMissing)
        : adapters.map((adapter) => {
          // The transport's own settings belong to the transport's card: the
          // unfold control sits in the card header and never moves.
          const foldable = adapter.id === "delta-chat" && adapterTree
          return h("div", { key: adapter.id, style: css.card },
            h("div", { style: { ...css.row, borderBottom: "none", alignItems: "center", flexWrap: "wrap", rowGap: 8 } },
              h("span", { style: css.value }, adapter.id),
              h("span", { style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end", marginLeft: "auto" } },
                h("span", { style: css.muted }, adapterStateText(adapter.state)),
                h(Toggle, {
                  checked: adapter.enabled !== false,
                  disabled: busy === `adapter:${adapter.id}` || state?.enabled === false,
                  label: adapter.id,
                  onChange: (next) => runAction("setAdapterEnabled", {
                    id: adapter.id,
                    enabled: next === true || next?.target?.checked === true,
                  }),
                }),
                foldable
                  ? h("button", {
                    type: "button",
                    "aria-expanded": openAdapter,
                    style: css.foldLink,
                    onClick: () => setOpenAdapter(!openAdapter),
                  },
                    h("span", null, openAdapter ? TEXTS.foldClose : TEXTS.foldOpen),
                    h("span", { style: { ...css.chevron, transform: openAdapter ? "none" : "rotate(180deg)" } },
                      h("svg", {
                        width: 10, height: 10, viewBox: "0 0 24 24", fill: "none",
                        stroke: "currentColor", strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round",
                        "aria-hidden": true,
                      }, h("path", { d: "M6 9l6 6 6-6" }))))
                  : null)),
            adapter.addr ? h("div", { style: { ...css.muted, wordBreak: "break-all" } }, adapter.addr) : null,
            (() => {
              const prefixes = adapter.commandPrefixes
              if (!prefixes) return h("div", { style: css.muted }, `${TEXTS.commandPrefixes}：${TEXTS.commandPrefixUnavailable}`)
              const kernel = Array.isArray(prefixes.kernel) ? prefixes.kernel : []
              const own = Array.isArray(prefixes.adapter) ? prefixes.adapter : []
              if (!kernel.length && !own.length) return h("div", { style: css.muted }, `${TEXTS.commandPrefixes}：${TEXTS.commandPrefixEmpty}`)
              return h("div", { style: { display: "flex", flexDirection: "column", gap: 2 } },
                h("span", { style: css.label }, TEXTS.commandPrefixes),
                h("span", { style: { ...css.muted, wordBreak: "break-all" } }, `${TEXTS.commandPrefixKernel}：${kernel.length ? kernel.join("、") : TEXTS.commandPrefixNone}`),
                h("span", { style: { ...css.muted, wordBreak: "break-all" } }, `${TEXTS.commandPrefixAdapter}：${own.length ? own.join("、") : TEXTS.commandPrefixNone}`))
            })(),
            foldable
              ? h("div", { style: { height: foldable ? adapterBodyHeight : 0, overflow: "hidden", transition: "height 220ms cubic-bezier(.22,.68,.25,1)" } },
                h("div", { ref: adapterBodyRef, style: { minWidth: 0, paddingTop: 8 } }, adapterTree))
              : null,
            null)
        })

      const adaptersTab = h("div", { style: css.wrap },
        h("div", { style: css.muted }, TEXTS.adaptersHint),
        state?.enabled === false ? h("div", { style: css.muted }, TEXTS.adaptersKernelOff) : null,
        adapterList)

      const trashEntries = state?.trash || []
      const trashTab = h("div", { style: css.wrap, "data-ouk-panel": "trash" },
        h("div", { style: css.sectionTitle }, TEXTS.trashTitle),
        h("div", { style: css.muted }, `${TEXTS.trashHint} 当前保留 ${Number(state?.config?.trashRetentionDays) || 7} 天。`),
        trashEntries.length === 0
          ? h("div", { style: css.muted }, TEXTS.trashEmpty)
          : trashEntries.map((entry) => {
            const kindLabel = ({
              person: TEXTS.trashKindPerson,
              group: TEXTS.trashKindGroup,
              memoryItem: TEXTS.trashKindMemory,
              historyEntry: TEXTS.trashKindHistory,
              schedule: TEXTS.trashKindSchedule,
            })[entry.kind] || entry.kind
            return h("div", { key: entry.id, style: css.card },
              h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 } },
                h("div", { style: { display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: "1 1 200px" } },
                  h("span", { style: css.sectionTitle }, `${kindLabel} · ${entry.label || entry.id}`),
                  h("span", { style: css.muted }, `${CARD_DATE(entry.deletedAt)} · ${TEXTS.trashExpires.replace("{n}", String(entry.daysLeft ?? 0))}`)),
                h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                  h(Button, {
                    variant: "outline", size: "sm", disabled: busy === "restoreTrash",
                    onClick: () => runAction("restoreTrash", { id: entry.id }),
                  }, TEXTS.trashRestore),
                  h(Button, {
                    variant: "outline", size: "sm", disabled: busy === "purgeTrash",
                    onClick: () => {
                      if (typeof window !== "undefined" && window.confirm && !window.confirm(TEXTS.trashDeleteConfirm)) return
                      runAction("purgeTrash", { id: entry.id })
                    },
                  }, TEXTS.trashPurge))))
          }))

      const contentFor = (id) => (id === "core" ? core : id === "people" ? peopleTab : id === "prompts" ? prompts : id === "memory" ? memory : id === "time" ? time : id === "trash" ? trashTab : adaptersTab)

      // This root is the settings page scroller. `overflow-y: scroll` keeps the
      // bar always present, so switching tabs cannot squeeze content sideways;
      // the host's slot wrapper (`display: contents`) is not relied on.
      return h("div", { ref: rootRef, style: { ...css.wrap, overflowY: "scroll" } },
        createPortal ? createPortal(scheduleDialog, themeHost(rootRef.current) || document.body) : scheduleDialog,
        h("div", null,
          h("div", { style: { display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" } },
            h("div", { style: { fontSize: 16, fontWeight: 500 } }, TEXTS.title),
            note ? h("div", { style: { ...css.muted, margin: 0, fontSize: 12 }, role: "status", "aria-live": "polite" }, note) : null),
          h("div", { style: css.intro }, TEXTS.intro)),
        h("style", { "data-plugin-css": "dsh-ouk-core/settings.css" }, SETTINGS_CSS),
        h("div", { className: "ouk-strip" },
          h("div", {
            ref: tabsRef,
            className: "ouk-tabs",
            role: "tablist",
            "data-ouk-pill": pill && pillReady ? "" : undefined,
            style: pill ? { "--ouk-pill-x": `${pill.x}px`, "--ouk-pill-y": `${pill.y}px`, "--ouk-pill-w": `${pill.w}px`, "--ouk-pill-h": `${pill.h}px` } : undefined,
          }, TAB_IDS.map(tabButton))),
        h("div", { className: "ouk-pages" },
          h("div", { ref: leavingRef, className: "ouk-leaving", "aria-hidden": true }),
          h("fieldset", {
            key: editor ? `editor-${editor.id}` : tab,
            ref: rowsRef,
            className: "ouk-rows",
            role: "tabpanel",
            "data-ouk-page-enter": direction === 1 ? "forward" : "back",
          }, editor
            ? h(MemoryEditor, { person: editor, onClose: closeEditor })
            : contentFor(tab))))
    }

const DELTA_API = "/dsh-ouk-delta/api"


const DELTA_T = {
  title: "Delta Chat 适配器",
  intro: "这个卡片只管传输：账号、连接、邀请链接。人和记忆都在 Ouk core 卡片里。",
  state: "状态",
  running: "运行中",
  stopped: "已停止",
  addr: "地址",
  account: "accountId",
  invite: "邀请链接",
  none: "（还没有账号。确认适配器已启用，启动后会自动申请账号）",
  waiting: "正在准备账号和邀请链接，请稍候…",
  stopped: "Delta Chat 适配器当前没有运行。请确认内核总开关和 Delta Chat 开关都已打开，然后点「重新尝试启动」。",
  kernelOff: "内核总开关已关闭：请先到「核心」打开内核，再启用 Delta Chat。",
  adapterOff: "Delta Chat 适配器已停用：请到「适配器」打开 Delta Chat 开关。",
  notReady: "账号还没准备好：请先按上面的错误提示修复，然后点「重新尝试启动」。",
  retry: "重新尝试启动",
  retrying: "正在重新启动…",
  retryHint: "修复后点「重新尝试启动」；如果仍然失败，请查看 DSH 日志里的 [ouk:delta-chat]。",
  rpcHint: "请检查运行环境里是否有可执行的 deltachat-rpc-server：缺依赖就安装上面提示的 @deltachat/stdio-rpc-server-… 包；已有就把它写进 Delta 插件配置的 binary，或设置环境变量 DELTA_CHAT_RPC_SERVER。改好后重启 DSH 或点「重新尝试启动」。",
  apiHint: "Delta Chat 设置接口没有响应。请确认 Ouk core 和 Delta Chat 适配器插件都已安装并启用，然后重启 DSH 再刷新此页。",
  errorTitle: "Delta Chat 启动失败",
  busy: "处理中…",
  copy: "复制",
  copied: "已复制",
  dataDir: "数据目录",
  relay: "中转站地址",
}

const deltaCss = {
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

async function deltaCall(action, payload = {}) {
  const response = await fetch(DELTA_API, {
    method: action ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: action ? JSON.stringify({ action, ...payload }) : undefined,
  })
  const text = await response.text()
  let data
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`Delta Chat 设置接口返回了非 JSON 内容（HTTP ${response.status}）`)
  }
  if (!data || typeof data !== "object") throw new Error(`Delta Chat 设置接口返回格式不正确（HTTP ${response.status}）`)
  if (!response.ok && data.ok !== false) throw new Error(data.error || `Delta Chat 设置接口请求失败（HTTP ${response.status}）`)
  return data
}

function deltaProblemHint(message) {
  const text = String(message || "")
  if (/deltachat-rpc-server|DELTA_CHAT_RPC_SERVER|stdio-rpc-server|配置里的 binary|binary 不存在|RPC server/i.test(text)) return DELTA_T.rpcHint
  return DELTA_T.retryHint
}

function DeltaSection() {
  const [state, setState] = useState(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState("")
  const [copied, setCopied] = useState(false)
  const [draft, setDraft] = useState({})
  const dirtyRef = useRef(new Set())
  const [dirty, setDirty] = useState(false)

  const load = useCallback(async () => {
    try {
      const data = await deltaCall()
      if (!data.ok) throw new Error(data.error || "读取失败")
      setState(data)
      setDraft((current) => {
        const incoming = data.settings || {}
        if (!dirtyRef.current.size) return incoming
        const next = { ...incoming }
        for (const key of dirtyRef.current) {
          if (key in next) next[key] = current[key]
        }
        return next
      })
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
      const data = await deltaCall(action)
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
      const data = await deltaCall("saveSettings", { values: draft })
      if (!data.ok) throw new Error(data.error || "保存失败")
      dirtyRef.current.clear()
      setDirty(false)
      setDraft(data.values || data.state?.settings || {})
      if (data.state) setState(data.state)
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

  if (error) return h("div", { style: deltaCss.wrap },
    h("div", { style: { color: "var(--dsw-alias-state-error-primary)", wordBreak: "break-word" } }, error),
    h("div", { style: deltaCss.muted }, DELTA_T.apiHint))

  const problem = String(state?.error || "")
  const retryButton = h(Button, {
    variant: "outline", size: "sm", disabled: busy === "restart",
    onClick: () => run("restart"),
  }, busy === "restart" ? DELTA_T.retrying : DELTA_T.retry)
  const inviteFallback = (() => {
    if (!state) return "…"
    if (problem) return DELTA_T.notReady
    if (state.coreEnabled === false) return DELTA_T.kernelOff
    if (state.adapterEnabled === false) return DELTA_T.adapterOff
    if (!state.running) return DELTA_T.stopped
    return DELTA_T.waiting
  })()
  const canRetry = state && !state.invite && state.coreEnabled !== false && (problem || !state.running)

  return h("div", { style: deltaCss.wrap },
    h("div", null,
      h("div", { style: { fontSize: 16, fontWeight: 500 } }, DELTA_T.title),
      h("div", { style: deltaCss.intro }, DELTA_T.intro)),
    problem ? h("div", { style: { ...deltaCss.card, borderColor: "var(--dsw-alias-state-error-primary)" } },
      h("div", { style: { ...deltaCss.label, color: "var(--dsw-alias-state-error-primary)" } }, DELTA_T.errorTitle),
      h("div", { style: { ...deltaCss.value, whiteSpace: "pre-wrap" } }, problem),
      h("div", { style: deltaCss.muted }, deltaProblemHint(problem)),
      canRetry ? retryButton : null) : null,
    h("div", { style: deltaCss.card },
      h("div", { style: deltaCss.row }, h("span", { style: deltaCss.label }, DELTA_T.state), h("span", { style: deltaCss.value }, state ? (state.running ? DELTA_T.running : DELTA_T.stopped) : "…")),
      h("div", { style: deltaCss.row }, h("span", { style: deltaCss.label }, DELTA_T.addr), h("span", { style: deltaCss.value }, state?.addr || "—")),
      h("div", { style: deltaCss.row }, h("span", { style: deltaCss.label }, DELTA_T.account), h("span", { style: deltaCss.value }, String(state?.accountId ?? "—"))),
      h("div", { style: { ...deltaCss.row, borderBottom: "none" } }, h("span", { style: deltaCss.label }, DELTA_T.dataDir), h("span", { style: deltaCss.value }, state?.dataDir || "—"))),
    h("div", { style: deltaCss.card },
      h("div", { style: deltaCss.label }, DELTA_T.relay),
      (state?.transports || []).length
        ? h("div", { style: deltaCss.value }, state.transports.map((item) => `${item.current ? "▶ " : ""}${item.addr}`).join("\n"))
        : h("div", { style: deltaCss.muted }, "—"),
      h("div", { style: deltaCss.label }, DELTA_T.invite),
      h("div", { style: { ...deltaCss.value, whiteSpace: "pre-wrap" } }, state?.invite || inviteFallback),
      state?.invite ? h(Button, { variant: "outline", size: "sm", onClick: copy }, copied ? DELTA_T.copied : DELTA_T.copy) : null,
      canRetry && !problem ? retryButton : null),
    h("div", { style: deltaCss.card },
      h("div", { style: deltaCss.label }, "适配器设置"),
      (state?.schema || []).map((field) => h("div", { key: field.key, style: deltaCss.row },
        h("span", { style: deltaCss.label }, field.label),
        h(TextField, {
          type: field.kind === "number" ? "number" : "text",
          min: field.min,
          max: field.max,
          value: draft[field.key] ?? "",
          onChange: (event) => {
            const value = event.target.value
            dirtyRef.current.add(field.key)
            setDirty(true)
            setDraft((current) => ({ ...current, [field.key]: value }))
          },
        }))),
      h(Button, { variant: "primary", size: "sm", disabled: busy === "settings", onClick: saveSettings }, busy === "settings" ? DELTA_T.busy : "保存"),
      dirty ? h("span", { style: deltaCss.muted }, "有未保存的修改") : null))
}

    function apply(ctx) {
      CLIENT_CTX = ctx
      // The bundled Delta Chat transport contributes its own card to the
      // adapters tab from this bundle, so a single install needs no second
      // client plugin.
      ctx.slots.inject("ouk.settings.tab", () => ctx.slots.register({
        name: "ouk.settings.tab",
        id: "delta-chat",
        label: () => "Delta Chat",
      }, DeltaSection))
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: "ouk-core",
        order: 5,
        label: () => "Ouk core",
        // Adapter cards mount inside the core section's own tab strip; a child
        // slot has to be declared here or adapters have nowhere to register.
        children: { "ouk.settings.tab": { kind: "list", scope: "root" } },
      }, Section))
    }

    const inject = ["slots"]

    return { apply, inject }
  },
})
