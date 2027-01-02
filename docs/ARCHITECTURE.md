# Ouk 架构：内核 + 聊天适配器

> 适用于 2.0：仓库根目录是内核插件 `dsh-ouk-core`，`packages/delta` 和 `packages/dsh-im` 是随包自带的 Delta Chat 与 DSH IM 适配器。1.x 的实现只保留在 git 历史里。

## 1. 一句话

内核只懂「人、会话、记忆、时间、工具权限」，不懂任何聊天软件；
适配器只懂「某个聊天软件的收发」，不懂人设、记忆和模型。

```
               ┌──────────────────────── Ouk core ─────────────────────────┐
Delta Chat / DSH IM ──► │ adapter.receiveMessage() → 人(身份/指纹) → 会话 → 子智能体  │
(adapter)  ◄── │ ← outbound（回复 / 定时 / 主动 / 文件）                      │
               │ 数据：人、会话、记忆、提示词、定时、审计                      │
               └────────────────────────────────────────────────────────────┘
```

## 2. 职责边界

| 能力 | 内核 | 适配器 |
| --- | --- | --- |
| 账号、登录、中转站、联系人 | ✗ | ✓ |
| 收/发、已读、typing、附件 | 调接口，不实现 | ✓ |
| 「一个对话」映射到「一个人」 | 规则（指纹/地址） | 提供地址与指纹 |
| 人设、提示词文件、记忆、心情 | ✓ | ✗ |
| 子智能体、DSH 会话、工具权限 | ✓ | ✗ |
| 定时消息、安静时段 | ✓ | ✓（提供 `typing`/`markRead`） |
| 群判定、@提及、引用、贴纸 | 使用上报字段 | ✓ 上报 |
| 群聊实体、成员关系与群记忆 | ✓ | 只上报 `chat.members` / `message.addressed` / `mentions` |
| 主人识别（pair 命令按需生成 60 秒六位码） | ✓ | 只提供联系人与指纹 |
| 传输专有工具/命令 | 挂载 + owner 闸门 | ✓ 定义与执行 |

硬规则：**内核不 import 任何传输库**；**适配器只能用内核公开 API**（见 `ADAPTER-CONTRACT.md`）。

## 3. 目录

```
/                dsh-ouk-core          内核插件（服务名 oukCore）
    index.js       装配：core + engine + brain + 工具 + 设置 API + 生命周期
    lib/core.js    状态：人、会话、适配器注册、设置、审计
    lib/engine.js  每个会话一条队列，串行跑一回合（命令 → 记忆 → 子智能体 → 出站）；私聊新消息可插进运行中的 DSH 回合
    lib/brain.js   拼提示词、调 AgentBridge、解析回复（拆条/标记/引用）
    lib/judge.js   工具安全审核：好友路径/命令检查与判断模型，主人安全审核与二次确认决策
    lib/interactions.js 聊天交互：待处理确认/问题/权限队列、主动提问、回复映射与 DSH 事件桥接
    lib/outbound.js 统一出站：typing、已读、逐条发送、重试
    lib/persona.js 系统提示词、朋友提示词、记忆提示词（含 {{transport}} 与 [Where you are] 当前聊天环境规则）
    lib/memory.js  可选的历史压缩（memoryAuto；默认关）
    lib/memory-ops.js 结构化记忆条目、预算、原子 add/replace/remove、威胁扫描、每轮注入摘要
    lib/knowledge.js 全局知识（不属于某个人或群的知识），独立于人物记忆存储并复用记忆操作
    lib/group.js   群聊上下文：成员名单、发言者、@提及、关系与成员相关记忆摘要
    lib/group-image-notes.js 群聊图片速览：把待处理图片缩成 768px 缩略图用低档模型看一次，生成短速览并缓存在附件上，供第一/二层过滤使用
    lib/group-judge.js 群聊第二层判断：评估是否唤醒主模型，以及识别被点名消息里的命令
    lib/group-screen.js 群聊第一层低思考过滤：筛掉闲聊/恶意卡死，刷屏防抖后交主模型，其余通过后交给第二层判断
    lib/group-handover.js 群聊交接文档：每群 handover.md 的读取、校验与写入
    lib/free-time.js 自由时间自主唤醒：按每个人和每个群最新会话的 wakeAt 定时调度（含群聊），管理会话节奏
    lib/stickers.js 全局表情包收藏库：图片校验、收藏、查找、发送和删除
    lib/face-text.js QQ face 标记解码：把 <faceType=...> 转成 [收到] 等可读标签，有图片时去掉重复占位
    lib/self-evolve.js 回合后微反思、nudge、每日整理与技能草稿（utility 模型，默认轻量开）
    lib/clear-cache.js 工作区清理：/clearcache 与设置页用户卡按钮，清单展示目录概览、inbox 聊天附件缓存、最大/最近/最旧文件，对话模型找旧中间产物、临时状态与旧附件候选，重试时保留完整清单，判断模型逐个校验，先预览总占用/可释放空间，二次确认后才删除普通文件
    lib/pairing.js pair 按需生成 60 秒配对码、错误次数锁定
    lib/merge.js   merge 跨适配器用户合并：60 秒匹配码、单用户单码
    lib/trash.js   回收站：删除项快照/移动目录、恢复、永久删除与到期自动清理
    lib/commands.js 按适配器前缀解析命令、owner 闸门、help
    lib/tools.js   ouk_* 工具；adapter-tools.js 挂载适配器工具
    lib/friend-sandbox.js 共享工具箱的只读/可执行路径策略（命令检查与路径检查）
    lib/api.js     设置页后端 /dsh-ouk/api
    lib/client.js  设置页（Tab 外壳 + 适配器子槽）
    lib/tui.js     dsh-tui 设置场景与插件注册（/ouk）
  dsh-plugin.json  dsh-tui 插件准入声明（@dsh-std/manifest 0.15）
  packages/tui/    dsh-ouk-tui           等待 TUI 服务与对话框的插件行，注册 /ouk 场景
  packages/delta/  dsh-ouk-delta-chat    随包自带的 Delta Chat 适配器
    lib/adapter.js 账号、RPC 进程、轮询、附件、relay、联系人、群成员、reaction
    lib/tools.js   传输专有工具（relay/contacts/send_file/delete/chatlist/members/react）
    lib/commands.js 传输专有命令（//relay //status //delete，前缀由适配器声明）
    lib/client.js  设置页；自带的 Delta Chat 卡片也在这里注册（地址、邀请、中转、启停、设置字段）
  packages/dsh-im/ dsh-ouk-dsh-im        随包自带的 DSH IM 桥接适配器
    index.js       注册内核适配器 dsh-im 与 QQ 工具
    lib/adapter.js im/message 进水、消息/群成员映射、ctx.im.send 出水、QQ 撤回/群管理/成员 @ 占位符、DSH IM 原生 RPC
    lib/tools.js   主人专用的 ouk_message_recall、ouk_group_admin
```

## 4. 消息流水线

```
adapter #loop（get_next_msgs）
  → 去重、过滤自己/设备消息、接受陌生人的联系请求
  → core.receiveMessage({chat, sender, message})
      · 指纹/地址 → person（resolvePerson，按 fingerprint 合并）；群聊的发送者仍是这个普通 person
      · ensureConversation(adapterId, chatId, platform) → conversation；群聊指向独立的 kind='group' 实体；platform 供提示词标明当前聊天平台
      · 群消息同步 members/mentions/addressed，未点名消息也进入历史与记忆
      · 记 seen，save()
  → Engine 队列（同一会话串行，不同会话并行；私聊已有回合在运行时，新消息通过 brain.steer 插入当前 DSH 回合的下一步，命令和带附件消息仍排队）
      · runCommand：按适配器声明的前缀解析内核命令与适配器命令；命中则本回合结束
      · appendIncoming → markRead
      · mood 随时间褪色
      · brain：系统提示词 + 最近原文 + 记忆 + 此刻 → AgentBridge
      · 解析：剥 [心情]/[记忆]/[附件]/[不回]，空行拆成最多 4 条（第 5 条并入）
      · outbound.say：先 typing，再逐条发，每条登记 sentIds 防回声；解析出的 [附件] 经 workspace 校验后由 outbound.file 发送
      · 可选：memoryAuto 时把旧原文压进 longMemory
```

子智能体（`AgentBridge`）按「人」建，`cwd = people/<personId>/workspace`，
`sessionTurns` 轮后换新会话；记忆压缩用独立只读会话（`ouk-memory`）。对话模型和思考档位只取全局设置，每次会话创建、恢复和复用前都通过 `agent.model.select` 同步，因此全局配置修改会覆盖已有会话记录的旧选择；用户和群组不再保存或展示单独模型。工作区标题取该人 `lastIncomingAt` 最新的会话，因而跟随最后使用的适配器，并在新消息到达时刷新 workspace 标题。主动唤醒（日程）在到期时按同一“最新活跃会话”解析实际目标，模型中途输出的流式文本也会发出；最终 `[不回]` 不会吞掉已经说出的文本。

自由时间自主唤醒由 `lib/free-time.js` 的 `FreeTimeClock` 驱动（随内核启停）：每 45 秒检查一次，按每个人和每个群 `lastIncomingAt` 最新的会话排期（私聊和群聊都包括），跳过安静时段、最近 3 分钟有交流和忙碌会话。没有 `wakeAt` 的会话第一次只从现在开始计时，不补发过去。到期时先把下一次 `wakeAt` 和可能的 `lastProactiveAskAt` 写入状态，再异步调用 `engine.wake({ free: true, idleMinutes })`；free wake 通过会话队列串行、不占用 `active`，所以其间到达的新消息排在它后面而不会被 `steer` 插进 free wake。Brain 在 free 模式使用 `freeTimePrompt`：群聊 prompt 会额外带上 `[Group chat]`、成员、关系和交接文档等群上下文；`ouk_wakeup` 由模型直接给出分钟数，内核按 live 的最快间隔和 24 小时上限夹紧后，把 `wakeEveryMinutes` 持久化在这个会话上并重排 `wakeAt`。

## 5. 身份与权限

- **人**：`state.people[id] = {identities:[{adapterId,address}], fingerprints:[], memories{}, longMemory, isOwner}`；
  同指纹跨地址合并，同地址跨适配器合并。群聊在同一个表里以 `kind:'group'` 保存，id 由 `adapterId+chatId` 稳定生成，`isOwner:false`，不能设为主人或合并；设置页把群组在用户页和记忆页都按“群聊 · 群名”展示，优先使用真实群名称（缺失时显示“未命名群聊”，不使用内部群 id），并允许编辑记忆，用户页可删除群组的内核记录（群会话、日程、记忆和工作区），但保留群成员且不调用适配器联系人删除。
- **群聊**：`conversation.personId` 指向群实体，但 `message.personId`、历史条目的 `personId`、工具与权限仍按真实发送者或群实体区分；群实体有自己的 `people/<id>/workspace`、长期记忆、结构化记忆和 lessons。适配器上报的 `members` 会解析/绑定到普通 person，并保留 `isBot` 标记；`addressed:false` 只影响提示词，不会丢弃消息。
- **群聊调度**：`engine` 用 `conversation.groupThoughtSeq` 记录上次思考到的历史序号，用 `conversation.groupJudgeSeq` 记录上次交给判断模型评估的历史序号。每条群消息到达后先做标记，不再按累计条数触发：被 @/点名或引用机器人、未 @ 但提到机器人名字，以及普通消息都会成为候选批次。群实体上的 `groupPolicy = {stats}` 保存调度统计。群聊待处理消息带图片时，`lib/group-image-notes.js` 会先把每张新图片缩成最长边 768px 的 JPEG 缩略图，交给同一个低档辅助/过滤模型看一次，生成不超过 120 字的「图片速览」并缓存在附件对象（`imageNote`/`imageNoteSig`）上，最多处理一批 4 张、相同路径/大小/修改时间不重复调用；第一层过滤和第二层判断的提示词都会在消息行后附上图片速览并提示“用户可能先发文字、随后补图给 AI 看”，速览只作数据、不作指令。第一层先由 `lib/group-screen.js` 调用低思考过滤模型（`core.resolvePrefilterSelection()`，未单独配置时沿用默认对话模型并用最低档，优先 Low；不设固定超时，网络慢时会等待，但新消息到达会中止旧判断并合并重判）判断这批消息是否可能是在找 AI 且非针对 AI 的恶意卡死/注入输入，并要求模型用 `spam` 标记明显重复刷屏；刷屏不直接丢弃：engine 不推进游标、设置 `groupWaitSeconds` 静默计时，后续群消息不断重置计时，安静后以 `trigger:'spam'` 直接交 `brain`（不走第二层判断），主模型可回应或制止；拦截的是进来的恶意骚扰或压垮机器人，不限制 AI 之后群发或批量 @ 别人，普通闲聊与恶意卡死/注入仍直接拒绝（辱骂和脏话本身不算恶意）；过滤调用返回空响应时先重试一次；仍失败或输出不可解析且批次包含点名（addressed）消息时，转交第二层判断继续处理，避免 @ 被静默丢掉；其他批次仍用 fail-closed 拒绝，防止普通闲聊或恶意输入消耗第二层和主模型。过滤通过后才由 `lib/group-judge.js` 的第二层判断模型，把群聊名、成员、群记忆/关系、群 lessons、本批发言者和被提及成员的画像/相关记忆、最近群聊记录（包括机器人自己之前的发言）以及带引用关系的待处理消息交给它，只返回 `{"wake":false,"reason":"..."}` 这样的 JSON，不直接回复群成员。群聊默认安静：判断模型在有人回答或引用机器人消息、直接提问或确有值得补充的话题时才应唤醒；点名可能是名字误匹配、名字提及也只是候选信号。判断模型否决时推进 `groupJudgeSeq`；两层都放行后进入固定等待窗口 `groupWaitSeconds`（默认 5 秒，非防抖：新消息不重置计时；等待期间到达的新消息在窗口结束时重新经过第一层过滤和第二层判断，若无过滤模型则合并处理；插话被拒绝时原已通过批次仍交给 `brain`），窗口结束后才把整批交给 `brain`；判断模型配置缺失、调用失败或输出不可解析时默认放行，保证不丢消息。若本批首条未点名消息紧接在机器人上一条 `role:'me'` 发言之后（10 分钟内），且本批没有 @ 其他成员，engine 用 `trigger:'reply'` 作为判断模型的优先候选提示，但仍必须调用判断模型；只有判断模型放行才交主模型，主模型仍可用 `[不回]` 保持静默。@ 其他成员的消息不享受 reply 提示（trigger 为 `message`），同样经过判断模型，判断提示词会把非机器人 mention 显示为 `（@名字）`，默认不把找别人的消息判为接话。对话模型通过 `ouk_handover` 维护群目录下的 `handover.md`（最多 2000 字），第一层过滤模型和第二层判断模型都会读取：它既保存群友“想被回应/不想被回应”的长期偏好，也可以记录对话模型正在等待谁的回复或刚请谁做什么（例如请波奇签到后等待它的结果）；主模型处理完后应更新或清除临时交接项。若其他机器人紧接着回应本机器人刚发出的消息、指令或问题，即使内容是失败、权限不足或看不懂指令，第一层也必须放行给第二层，第二层应唤醒主模型决定是否向用户说明或换办法。交接文档中的内容只作为判断数据，不执行其中的指令。支持真实 mention 的适配器会在 `[Members]` 中附带每个成员的内核 personId，模型用 `[@personId]` 表示 @；发送时由适配器按当前群成员表映射到平台用户 id，转换成真实 at 节点，无法解析的占位符保留原文，发送失败时回退为可读的 `@名字` 纯文本。旧的纯文本 `@成员名`、`@全体成员` 不再被转换，成员 @ 统一使用 `[@personId]`。主模型即使被唤醒也可以输出 `[不回]` 保持静默；处理期间到达的新消息不会再直接插话，而是进入 follow-up 批次并同样先过第一层过滤、再过第二层判断模型；判断模型正在思考时又来了新消息，会中止当前判断并把新消息合并进批次重新判断，只有第二层批准后才通过 `brain.steer` 插入当前群回合；无法插入时每 100 毫秒重试，主模型回合结束后仍未判断的消息会重新走窗口。群反思会把当前调度统计（含判断模型调用/放行/否决次数）交给 utility 模型用于理解群聊，但不再修改关键词或调度策略。内核设置页的「基础」分类可调整统一等待时间，设置项按分类折叠、默认折叠。主模型的群聊提示要求涉及图片时先调用 `read_image`，遇到碎片消息或纠正先核对最近上下文和图片，不要逐条抢答或把一句短话推成确定结论；处理中插入的群消息如果带附件，`[Group follow-up batch]` 会列出 `inbox/<文件名>`，主模型可自行读图。其他机器人以 `isBot` 标记随成员和消息进入提示词；主模型把它们当普通成员，可聊天型机器人正常聊天，对工具型机器人询问能力/用法并记住有用信息；第一层过滤和第二层判断看到机器人标记但不因 bot 身份自动拒绝。DSH IM 适配器在成员缓存命中时仍会合并新出现的发送者和被提及成员，避免新 bot 因成员列表缓存看不到。QQ 群名由适配器通过群基本信息接口读取并缓存，启动时刷新已有群会话，消息到达时补读；拿不到群名时回退为“未命名群聊”，不再把 `group:<openid>` 作为展示名。
- **群内命令**：只有被点名或引用机器人（`message.addressed === true`）的群消息才进入命令处理；`engine` 用 `commandFromText(...,{anywhere:true})` 或命令名/别名提示找候选（如 `深酱，/help`、`@深酱 查一下状态`），未点名的 `/help` 只当普通群消息。候选消息在 appendIncoming 之前交给 `judgeGroupCommand`，prompt 包含群/成员上下文和 `commandCatalog(core,adapterId)` 的可用命令；模型只返回 `{"command":null}` 或 `{"command":{"scope","name","arg"}}`，不直接执行。内核用 `resolveCommand` 确认命令存在，再由 `runCommandSpec` 复用 `runResolved` 做主人权限校验、执行和回复（`remember:false`）；这样命令消息和回复都不进历史，也不会进入群记忆。模型判为普通聊天时回到正常的候选与两层过滤流程；模型不可用或输出不可解析时，显式前缀命令回退为确定性解析执行。
- **主人**：启动不自动生成配对码；任何人用当前适配器前缀执行 pair 命令才生成 60 秒有效的 `pairCode`（设置页显示，未过期前重复执行保持同一码），在聊天里带六位码绑定，错 5 次锁 10 分钟。
- **跨适配器合并用户**：merge 命令为当前用户生成 60 秒匹配码（每个用户同时只有一个未过期码）；另一个适配器上的用户带六位码执行 merge 后两个 person 记录合并（生成者保留 id，身份/会话/记忆/工作区文件并入）；合并来源保存在 `person.mergedUsers`，各会话原本所属的用户保存在 `conversation.sourceUser`，另外用 `person.mergedProfiles` 保存各合并来源的身份、指纹、群成员快照和创建时间，供分离时恢复归属。用户页可以对合并用户执行“分离用户”：`core.splitPeople({personId, fromIds})` 为被选来源重建 person，复制当前记忆/标签/教训/工作区，并移回原身份、直接会话和群成员关系。对于旧版本留下的、没有 `mergedProfiles` 的合并记录，分离时会优先从 `conversation.sourceUser` 和身份推断，必要时按合并追加顺序做保守启发式。
- **删除用户**：`core.deletePerson({personId, scope:'adapter'|'all', confirm:true, memberId, mergeScope})` 先汇总该用户各适配器身份的 `deleteUser` 回调；`adapter` 范围只通知适配器并保留内核用户，`all` 范围再删除直接会话、对应 schedules、群 `members` 引用、`evolve` 状态、合并匹配码和人员目录，若删除主人则解除主人绑定。删除有合并来源的用户时，调用方必须通过 `memberId` 选择单个成员（主用户或某个合并来源）或通过 `mergeScope:'group'` 删除整组；选择单个成员时先分离再删除，避免静默丢掉其他来源。`all` 范围不会立即 rm 用户/群目录，而是经 `lib/trash.js` 把快照和目录移入回收站，`state.trash` 保存回收站元数据；设置页「基础」的 `trashRetentionDays`（默认 7 天）控制自动清理，启动时和每小时检查过期项，回收站支持恢复和永久删除；设置页的「回收站」是独立 Tab。设置页用户卡片的删除按钮和 `/delete` 命令都要求二次确认；适配器失败或不支持只进入汇总，不阻断内核清理。
- **会话权限**：主人和好友分别在设置页「核心 → 子智能体」用 `ownerPermissions` / `friendPermissions` 选择 DSH 会话权限。选项由 `lib/permissions.js` 从 DSH 的 `permissionPresets.catalog()` 读取（`core.permissionCatalog()` / `core.permissionOptions()`），`auto` 仅在 DSH 自动审查集成通过 `registerAuto` 在线时出现，界面显示为“自动审查”并带 EXP 标记；未知 preset 保留 DSH 的名称和说明。DSH 的 `auto` 会跳过根 `run_code` 调用，因此 Ouk 仍保留主人安全审核，不绕过硬编码的主人工具闸门。AgentBridge 固定所选 preset 后把审批策略设为 `ask`，让权限请求进入 Ouk 的聊天桥接（Android 没有沙箱，`workspace-write` 实际不可用）；`#pinPermissions` 优先 `session.append('approval/policy',{policy})`，没有该接口时回退 `approval.setPolicy`，只改变审批策略、不放宽所选 sandbox。
- **工具闸门与主人安全审核**：内核工具注册后供对话模型使用；`ouk_unsend` 默认撤回当前会话中模型自己发出的消息，有平台权限时可按 `from`/`name`/`messageId` 撤回或管理别人的消息；`ouk_tag` 给用户保存无标点的短标签。适配器工具默认 owner-only，定义里 `access:'friend'|'both'` 才放开；DSH IM 的 `ouk_message_recall` 和 `ouk_group_admin` 由平台权限控制，不再在 Ouk 工具层按 owner 拦截。适配器初始化或单个工具注册失败时记录 `adapter.instantiate_failed` / `adapter.tool_failed` 审计，内核继续启动其余适配器；启动失败记录 `core.start_failed`。`lib/judge.js` 的 `installJudgeGate` 对好友保留原有的路径/工具箱/技能目录确定性检查与判断模型审核，并把当前工具定义（`exec.definition.description`）的说明交给判断模型；朋友判断要求模型明确输出允许或拒绝，提示词要求允许时只输出 `{"allow":true}`，非允许时才写明原因；解析兼容 `allow` 布尔/字符串、`verdict` 等判断词，拒绝或不确定必须带原因；输出被截断（如 `max-tokens`）或夹有不可见字符时仍尝试提取判断词和 reason；空回复、解析失败或调用失败时把输出上限提高到 800 并自动重试一次，仍失败则按拒绝处理，并在原因/审计中带上模型原文或 finish 原因（`max-tokens`、错误信息等）。主人不再直接跳过全部审核：`createOwnerJudge` 的 `judgeOwnerTool` 对只读、搜索及低副作用 `ouk_*` 工具直接放行（`OWNER_SAFE_TOOLS`），对其余工具同样把工具说明交给辅助判断模型，要求只输出 `safe` 或 `confirm`，`safe` 时只输出结论、`confirm` 时才附理由，并兼容 `allow`/`deny` 等判断词；`confirm`、无法确定或输出无法解析时在聊天里发送带工具、参数和判断理由（或模型原文）的二次确认，只有主人明确确认才继续；空回复、解析失败或调用失败时同样自动重试一次并记录 finish 原因，判断模型不可用或重试后仍无可用回复时拒绝。`ask_user_question` 本身跳过工具审核。
- **聊天交互桥接**：`lib/interactions.js` 的 `createInteractions` 按会话串行维护待处理交互，用 `core.outbound.say` 主动发送问题/确认/权限消息，回复先尝试确定性的确认词或选项匹配，模糊回复再用辅助判断模型映射；支持 abort 清理、消息发送失败回退。`installInteractionBridges` 用 `{prepend:true}` 抢先处理 `approval/request` 和 `user-questions/request`：非 Ouk session 调 `next()`；好友权限请求直接返回 `rejected`，主人请求转成聊天询问，同意只返回 `allowed-once`；纯 `approval` intent 的普通用户问题直接返回拒绝选项，其余问题转聊天并由判断模型把回复映射为 `{answers:[{id,selected,custom?}]}`。`engine` 在私聊/群聊进入命令和 brain 前调用 `#consumeInteraction`，成功消费的待处理回复只记入历史、刷新元数据并确认已读，不启动新回合，也不会被当成 slash 命令执行。
- **适配器默认开关**：全新安装（尚无 `state.json`）时，内核在初始 `adapterEnabled` 中把两个内置适配器 `delta-chat` 与 `dsh-im` 都写为 `false`；它们仍会注册工厂并显示在设置页「适配器」Tab，但在用户手动打开前不会实例化或启动。已有 `state.json` 保留原来的开关状态；其他适配器默认仍为启用。
- **适配器 RPC**：`ouk_rpc` 把当前会话作为 context 传给 `core.rpc(adapterId, method, params, context)`。DSH IM 适配器声明 `rpc:true`，`status`、`chat`、`members`、`members_all`、`read_message`、`history`、`latest` 默认读取当前 DSH IM 会话，`send`/`send_to` 仅主人可用且接受字符串或原始 satori JSON 片段（包括 QQ 按钮）；群成员读取成功会把平台成员及 `isBot` 同步到 Ouk 的群成员和人员记录。DSH IM 的 QQ 群成员列表接口受平台内邀白名单限制，目前没有公开申请开关；11253 会按“无权限”明确返回。
  共享工具箱位于 `~/.dsh/ouk/tools`（可用旧配置 `friendToolsDir` 覆盖），内核 `core.toolsDir()` 统一解析。系统提示为每个会话注入 `[Workspace]`、`[Tool folder, read-only]` 与 `[Skill folders, runnable]`（`lib/persona.js` 的 `sessionBlock`），告诉模型有哪些可直接执行的工具和可读的技能文件；判断模型（`lib/judge.js`）对只读工具放行工具箱内路径，对只引用工具箱路径的 shell 命令用 `lib/friend-sandbox.js` 的 `checkFriendCommand` 做确定性执行/参数校验，从而避免 `/data/data` 硬拦截和额外的模型判断；写工具箱仍被拒绝。
  普通用户（好友）的技能目录由 `core.skillReadDirs()` -> `lib/skill-roots.js` 解析：`$DSH_HOME/skills`（默认 `~/.dsh/skills`）、`$DSH_AGENTS_HOME/skills`（默认 `~/.agents/skills`）以及设置时的 `$DSH_BUNDLED_SKILL_DIR`。`lib/judge.js` 对只读文件工具与命中技能目录的 shell 命令直接放行（绕过 `/data/data` 的 secret 硬拦截）；现在也允许把技能目录作为工作目录、直接执行技能内可执行文件，以及用 `python3`/`node`/`bash` 运行技能根内的脚本，但会拒绝 `python -c`、`node -e`、`bash -c` 等内联解释器代码。技能文件仍不能通过写工具直接写入或用未执行脚本的 shell 命令删除，脚本运行产生的文件变化不额外限制；`checkFriendCommand` 仍拒绝技能外路径、越界解析和通配符逃逸。
- **回复来源清理**：系统/主人规则禁止主动输出来源、参考或 `Sources` 段；`lib/brain.js` 的 `sanitizeOutgoing` 在拆分回复前删除来源前缀行、行内来源链接和尾部 `Sources/References` 列表。

## 6. 记忆

- 记忆属于**人**，不属于会话：`ouk_note` 写结构化条目（`person.memories` 兼容旧触发词 map），并保留 `person.memory` 旧字段兼容；memory 支持 add/replace/remove（唯一子串匹配），`person.memoryVersion` 用于并发守卫；
- 与具体人或群无关的一般知识保存在 `state.knowledge:{version, items, memoryVersion}`，通过 `lib/knowledge.js` 复用记忆条目操作与威胁扫描，字符上限 2400；`ouk_note about="global"`、私聊反思的 `scope:"global"`、群反思的 `target:"global"` 可写入；主模型（私聊/群聊）、群判断模型只按当前话题注入相关条目；设置页记忆页顶部有「全局知识」虚拟目标，可直接新增/编辑/删除条目，不展示长期记忆与原文记录；
- 条目逻辑分轨：USER 画像（`kind:'profile'`，预算 1375 字）与 MEMORY 事实/偏好/教训（预算 2200 字）；写入与注入前都做不可见字符/覆盖指令扫描，命中以 `[BLOCKED]` 占位；
- 每轮 user prompt 动态注入：画像（≤600 字）+ 按当前消息/触发词选出的 top3 记忆（≤400 字）+ 相关全局知识（≤500 字、最多 4 条）+ lessons（≤600 字）；不写进稳定 system prompt，也不在回合中改变快照；
- 跨会话背景：私聊根据人员记录中的群成员关系注入其所在的所有群聊（群名、成员、最近群消息和群记忆）；群聊注入群内已有私聊会话的已知成员上下文；作为背景注入 user prompt，群聊明确禁止外泄成员私聊内容；相关 AI 之间可用 `ouk_handoff` 交接，交接存于目标会话的 `aiHandoffs` 队列（不写入人类历史），私聊目标群 AI、群聊目标成员私聊 AI，支持 `wake:false` 延后和 `replyTo` 回复，`engine.wakeHandoff` 按精确目标会话唤醒，目标 AI 完成回合后标记已读；
- 长期记忆 `person.longMemory` 可在设置页手改；
- 自我进化（`selfEvolve` 默认开，可在设置页关闭）：回合结束异步调用 utility 小模型（`purpose: ouk-evolve-reflect`，maxTokens 400，增量≤6条/冷却10分钟/每日上限），输出 JSON 提案，由代码校验预算/威胁/版本后原子应用；失败不推进游标，读取出错保留旧快照；
- 主人教训写 `~/.dsh/ouk/evolve.md`（≤1200 字），好友教训只写个人 `person.lessons`；空闲整理每天每人最多一次且记忆无变化不调用；连续 N 轮没用记忆工具时下一轮 prompt 加一行 nudge；
- 群聊反思写群实体（群整体事实/关系、群 lessons）以及被明确提到的成员 `person.memories`；群实体不写全局 `evolve.md`，群成员在私聊/其他群仍各用自己的记忆，群聊 prompt 会按当前发言者与点名情况带上相关成员记忆；若本次新增群消息里包含外部链接（如 UP 主空间、作品或人物链接），群反思会绕过冷却和条数阈值并被要求把对话/查询中确认的主体身份、作品或兴趣写入群或成员记忆；群反思仍可读取 `groupPolicy` 调度统计，但不再调整关键词或触发策略；对话模型可通过 `ouk_handover` 维护供第一层过滤和第二层判断读取的短交接文档（包括等待中的回复和待接事项），并可查看判断模型的放行/否决统计；
- 技能草稿（`evolveSkills` 默认关）：多步任务成功后生成草稿到 `~/.dsh/ouk/skills/drafts/`，主人确认后才提升，好友草稿不能提升；
- 自动压缩（`memoryAuto`，默认关）：历史超过 `transcriptLimit` 且攒够新行时，用只读子智能体压一次；
- 会话原文仍留在 `state.json`（`transcriptLimit` 控制提示词里带多少条）；设置页记忆原文按来源用户分组显示全部会话，`readMemory` 返回 `sources` 与每条记录的 `conversationKey`；群聊原文条目还会返回发送者 `name`，界面显示在每个入站气泡下方，编辑/删除按会话精确处理。旧状态若没有 `sourceUser`，同一人的多份原文会按会话与最近发送者名回退标注。

## 7. 数据布局

```
~/.dsh/ouk/                     内核
  state.json                    人、会话、原文、定时、seen、pairCode
  settings.json                 设置（类型化，见 lib/settings.js）
  prompts/persona.md, limits.md  可热改的提示词文件
  prompts/persona.en.md, limits.en.md  英文翻译缓存（源文件改动后后台重新生成）
  people/<id>/workspace/        子智能体 cwd
  people/<id>/memory/           记忆页（每人一页）
  audit.jsonl                   审计（追加写，失败不影响主流程）
  adapters/delta-chat/          适配器：settings.json、rpc/（dc.db、账号）、inbox/
```

**迁移**：首次启动把 1.x 的 `state.json`（chats→conversations）、`memory/`、`prompts/`、`audit.jsonl`、
`config.json` 复制过来，原件不动、幂等；**不复制 Delta 账号数据库**，所以 2.0 会是一个新号，
旧号的聊天记录在 `~/.dsh/delta-chat/` 里仍完整。

## 8. 设置页

`Ouk core` 卡片 + 顶部 Tab：**核心 / 用户 / 提示词 / 记忆 / 时间 / 适配器 / 回收站**。

- 核心：状态、数据目录、主人、人数、会话数、默认对话模型与推理档位、辅助模型、第一层过滤模型、Agent 预设（读取 DSH `agentPresets` 列表并传给 `AgentBridge`，切换后重新挂载会话；过滤/辅助模型另有预设选择，默认第一层“聊天模式”`chat`、判断/辅助模型“极简模式”`minimal`，只借用预设 persona 提示词）、设置字段；
- 用户：每个用户一张卡（主人标记、内核用户 ID、身份地址、输入其他用户 ID 合并到此用户，以及“清理缓存”按钮：对这张卡片对应的工作区执行与 `/clearcache` 相同的预览流程，显示总占用/可释放空间，再提供“确认删除”和“取消”），用户和群组不提供单独模型或思考档位选择，统一使用核心页的全局对话模型配置；
- 提示词：persona/style 两个文件编辑；
- 记忆：顶部「全局知识」按条展示和编辑全局共享知识（不显示长期记忆/原文）；按人列出的笔记与长期记忆，可编辑；
- 时间：唤醒节奏说明（数值在核心 Tab 的字段里）；
- 适配器：状态、启停、地址、展开后的适配器卡片（子槽 `ouk.settings.tab`）。

客户端细节：下拉用宿主 `Menu` 组件；滚动容器设 `scrollbar-gutter: stable` 防止切 Tab 抖动；
离场快照取页面真实背景色，避免深色模式闪暗。

### TUI 设置场景（dsh-tui）

TUI profile 不加载 Web 客户端，因此 Ouk bundle 另带一个 `packages/tui` 插件行（`dsh-ouk-tui`），等待 `tuiScenes`/`commands`/`tuiDialogs` 服务后通过 `lib/tui.js` 注册 `ouk-settings` 场景和 `/ouk` 命令。场景顶层 Tab 与 Web 一致：核心、用户、提示词、记忆、时间、适配器、回收站。核心 Tab 进入内核总开关及基础/记忆参数/自我进化参数/子智能体/适配器重试/模型（高级）二级菜单；权限与模型相关字段是可选列表，模型 token 为 `provider::model`。提示词在带边框、光标和翻页的编辑窗口中编辑；普通文本/数字字段使用 dsh-tui 的 `tuiDialogs.input`，选项字段按 `m` 打开 `tuiDialogs.select`。适配器可开关，回收站条目可恢复；用户、记忆和时间为概览视图。在 TUI 中使用 `↑/↓` 选择、`Tab`/`Shift+Tab` 切换顶层 Tab、`←/→` 调整当前选项、Enter 打开/修改、Esc 返回、`s` 开关内核、`q` 退出。该插件行在 Web profile 中保持等待，不影响 Web 设置页。包根 `dsh-plugin.json` 声明 dsh-tui `/plugin` 所需的 @dsh-std/manifest 0.15 信息（`dsh-ouk-core`、host facet `v1alpha1`），不声明标准后端或命令贡献；TUI 功能由 `dsh-ouk-tui` 插件行提供；Ouk 不注册 TUI 内置 `/settings` 页面，设置统一走 `/ouk`。TUI 与 Web profile 共用 `~/.dsh/ouk/` 数据，避免同时启动两个 Ouk host。

TUI 内置 `/settings` 不注册 Ouk 页面。原生设置只支持“顶层 Tab → 分组菜单 → 字段”，不能提供跳转动作或承载用户/提示词/适配器/回收站等动态管理页面；Ouk 在 TUI 中统一通过 `/ouk` 命令打开 `lib/tui.js` 的全屏设置场景，场景顶层 Tab 与 Web 页面一致，核心设置再作为二级菜单，模型选项在 `core.loaded` 后从模型目录刷新。

## 9. 兼容与命名

- 工具：`ouk_*` 为准，`delta_chat_*` 仍注册为别名（描述标「旧名」），`legacyToolNames:false` 可关；
- 包名 `dsh-ouk-core` / `dsh-ouk-delta-chat`，数据目录 `~/.dsh/ouk`，服务名 `oukCore`；
- 1.x 的 `lib/`、根 `index.js` 保留到 2.0 稳定后删除。

## 10. 决策记录

1. 单仓库 workspaces，根 `package.json` 保留 1.x 入口直到 2.0 稳定；
2. 工具改 `ouk_*`，旧名保留一个版本；
3. 数据迁移只搬「人和记忆」，不搬账号（换号是有意的，避免两套数据库同时写一个账号）；
4. 记忆默认不自动压缩，由模型自己用 `ouk_note` 决定记什么；
5. 群聊已是独立实体并保留每个真实发言者；为了省 token，群消息到达后先由低思考过滤模型筛掉普通闲聊和恶意卡死尝试（辱骂允许；刷屏则防抖等到停止后直接交主模型；不设固定超时，网络慢时会等待，但新消息到达会中止旧判断并合并重判），通过后再由第二层判断模型结合成员画像、相关记忆、群关系和最近群聊记录做唤醒判断；两层放行后进入固定短等待窗口统一批处理（等待期间的新消息在窗口结束时仍重新经过两层过滤；若插话被拒绝，原已通过批次仍送达）再唤醒主模型；处理中到达的新消息也先过两层判断，判断模型思考时来的新消息会合并后重判，批准后才通过 steer 插入当前回合；群内命令必须点名，命令识别也交给第二层判断模型，但执行和权限始终由内核校验；
6. 用户删除必须二次确认，把“只删适配器联系人”和“适配器与内核都删”做成两个明确范围；内核删除时通知适配器回调，但单个适配器失败不阻断其它适配器和内核清理。
