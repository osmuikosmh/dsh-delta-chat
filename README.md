# Ouk core

Ouk core（`dsh-ouk-core`）是 DSH 的聊天人格内核：人、身份、会话、历史、记忆、心情、提示词、日程、命令、设置页都在这里。真正的聊天传输由**适配器**接入，仓库自带 Delta Chat 适配器（`packages/delta`，插件条目 id `dsh-ouk-delta-chat`）和 DSH IM 桥接适配器（`packages/dsh-im`，插件条目 id `dsh-ouk-dsh-im`）。QQ、微信、Telegram 之类的传输按同一份契约另写适配器，或通过 DSH IM 接入。

数据只有一份，放在 `~/.dsh/ouk/`；换 profile 不换数据。

## 安装

从仓库安装（仓库根目录就是内核插件，Delta Chat 与 DSH IM 适配器随包带上）：

```bash
pnpm dsh plugin add /path/to/dsh_ext
```

装到某个 profile 时，profile 的 `package.json` 里只需要一条：

```jsonc
"dependencies": {
  "dsh-ouk-core": "link:/path/to/dsh_ext"
},
"dsh": { "profile": { "bundles": ["dsh-ouk-core"] } }
```

重启 DSH 后，设置页里出现 `Ouk core` 卡片（核心 / 用户 / 提示词 / 记忆 / 时间 / 适配器 六个 Tab），`适配器` Tab 里是自带的 Delta Chat 和 DSH IM。DSH IM 尚未安装/启用时，DSH IM 适配器显示“等待 DSH IM 服务”，不会影响 Ouk 和 Delta Chat。

第一次启动时如果发现旧的 `~/.dsh/delta-chat/`（1.x 单体插件的数据），会**复制**到 `~/.dsh/ouk/`（源目录不动）。可以先看迁移计划：`ouk_migrate`（默认 dryRun）。

### 通过 DSH IM 接入 QQ

Ouk 不直接实现 QQ 协议；DSH IM 适配器监听 DSH IM 的 `im/message`，用 `ctx.im.send` 回复。先在 DSH 里安装并启用 DSH IM bundle，再在 IM 机器人页面创建 QQ 机器人（扫码或填写凭据）。**不要在机器人的分派设置里选择 DSH agent**：分派留空时 DSH 不自动回复，消息会交给 Ouk；如果给机器人配置了 `dispatch`，Ouk 适配器会跳过该机器人的消息，让 DSH 自己处理。当前桥接支持文本和图片、文件、语音等媒体附件（具体取决于 DSH IM/QQ 平台的媒体能力），已读、输入中、联系人和 RPC 能力仍未开放。DSH IM 自带的会话命令（`/stop`、`/clear`、`/new`、`/status`、`/help`）可能先于 Ouk 处理；Ouk 的其他命令如 `/pair`、`/people`、`/delete` 不受影响，遇到 `/help`、`/status` 被 DSH 接走时可用 `!help`、`!status`。

在 QQ 群聊里，Ouk 还提供两个仅主人可用的适配器工具：`ouk_message_recall`（撤回，默认当前会话最近一条自己发出的消息）和 `ouk_group_admin`（查看/审批入群申请、查询/设置/解除成员禁言、批量移除群成员）。这些动作要求 QQ 机器人在群内是管理员，并在 QQ 开放平台开启对应能力；入群申请通过列表接口读取，因为当前 DSH IM 不派发入群事件。群聊中支持真实 mention 的适配器会在成员列表里同时列出内核成员 id，AI 用 `[@<内核成员id>]` 写真实 @（例如 `[@p-xxxx]你好`），适配器发送时把内核 id 映射到平台用户并生成真实 at 节点，例如在 DSH IM 中变成可点击的 `@成员名 你好`。发送带 @ 的 QQ 消息时会临时切换到 markdown，即使连接器没手动开启 markdown，发送后恢复原模式；若 QQ 应用没有 markdown 权限导致发送失败，会自动回退为 `@成员名` 的纯文本（此时 @ 不可点击）。成员名优先取 QQ 群内昵称，群成员目录会分页读取并在发言/被提及时刷新；QQ 群成员列表接口受平台内邀权限限制，拿不到时只能列出已经在群消息里见过的成员。QQ 群聊回复会带上最近一条入站消息的被动回复上下文，在平台被动窗口（5 分钟/5 条）内作为被动消息发送，模型回复和命令回复都适用；窗口外或定时主动消息仍受 QQ 主动消息权限和配额限制。

### 从 1.x 升级

1. 卸载/停用旧的 `dsh-delta-chat` 插件（profile `bundles` 里删掉它），否则两个插件会抢同一个 Delta 账号；
2. 按上面的方式装 `dsh-ouk-core`；
3. 启动后数据自动迁移，工具前缀从 `delta_chat_*` 改成 `ouk_*`（旧名保留为别名）。

1.x 的代码不在当前工作树里，需要时从 git 历史取（`git log` 里 `2.0 发布前` 的提交）。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `index.js`、`cordis.patch.yml` | 内核插件入口与 bundle 补丁（同时插入内核、Delta Chat 和 DSH IM 适配器） |
| `lib/` | 内核：`core.js`（状态/适配器/设置/审计）、`engine.js`（回合流水线）、`brain.js`（子智能体）、`persona.js`（提示词）、`judge.js`（好友写入审核）、`api.js`（设置页后端）、`client.js`（设置页 UI） |
| `test/` | 内核测试（`node --test test`） |
| `skills/ouk-adapter-dev/` | 适配器开发 skill 的源文件（设置页「核心」里点「安装 skill」会复制到 `~/.dsh/skills/`） |
| `prompts/` | 默认的 `persona.md` 与 `limits.md`（首次启动复制到用户数据目录） |
| `docs/` | 架构、适配器契约、开发、发布 |
| `packages/delta/` | 自带的 Delta Chat 适配器（账号、收发、附件、中转站、RPC） |
| `packages/dsh-im/` | 自带的 DSH IM 桥接适配器（`im/message` 进水、`ctx.im.send` 出水；QQ 等平台由 DSH IM 提供） |

## 能做什么

- **一个主人**：先用当前适配器的 pair 命令生成 60 秒配对码（只在设置页「核心」卡片显示），再带上六位码完成绑定；主人拥有全部工具；好友的写入和命令要过判断模型，路径越界一律拒绝。
- **对话模型与 Agent 预设**：设置页「核心」选择默认对话模型、思考档位和 DSH Agent 预设；预设选项直接来自 DSH 的 `agentPresets`，与 DSH IM 的 Agent 预设列表一致，空值跟随 DSH 默认，切换后下一条消息会用新预设重新开会话。
- **记忆**：长期记忆 + 记忆条目（等级/权重/触发词/可选画像与来源）+ 原文记录；设置页里可以逐条编辑、删除、翻页加载。合并用户后记忆页会标出合并来源，并按原用户分组展示全部原文，编辑和删除精确到对应会话。
- **自我进化**：回合结束后由 utility 小模型异步提炼记忆和教训（默认开，不阻塞回复）；USER 画像、记忆条目和教训有字符预算与威胁扫描；每轮按当前消息只注入画像、相关记忆 top 3 和教训，system prompt 保持稳定。设置页「核心」可看用量、立即反思/整理、草稿提升。
- **会话**：每人一个固定工作区 `~/.dsh/ouk/people/<personId>/workspace`，同一会话跨重启复用；启动/停止/手动按钮都会整理多余会话，工作区标题显示该人最后使用适配器的 `适配器 · 会话ID` 并随新消息刷新。私聊中模型正在思考时又收到消息，会把新消息插进当前 DSH 回合，而不是等上一条回复完再排队；群聊也支持批量插话，但要先等一个固定的短窗口再合并送入当前回合。
- **聊天环境**：提示词会写明当前平台（如 QQ、飞书或 Delta Chat）、是私聊还是群聊以及会话名称；模型被要求留在当前会话，尽可能不主动提及其他聊天软件或其他会话，不知道当前群名/成员时直说看不到，不从别处猜。
- **群聊**：群是独立的特殊“用户”，有自己的长期记忆、教训和工作区；每位发言者仍是独立的人，提示词会带上成员、当前说话人、是否被点名、关系和相关成员记忆。每条群消息先进入一个固定等待窗口（默认 5 秒，新消息只加入同一批，不重置计时），窗口结束后，代码先做低成本标记：被 @/点名或引用机器人、命中群关键词、未 @ 但提到机器人名字，普通消息也一样进入候选批次，不再按累计条数决定是否处理。未 @ 的名字提及会再等一个短窗口（默认 5 秒）后送第二层判断模型；判断模型会看到最近的群聊记录（包括机器人自己之前的发言）和引用关系，默认保持安静，只有认为确实值得接话（例如有人回答或引用机器人的消息、直接提问等）才唤醒主模型；如果一条未点名、也没有 @ 其他成员的群消息紧接在机器人上一条发言之后（10 分钟内），判断时会标记为 `reply` 优先候选，但仍必须经过判断模型，只有判断模型放行后才交给主模型，主模型仍可以选择不回；@ 其他成员的消息同样交给判断模型，判断提示词会标出消息中 @ 的成员，避免把找别人的消息误当成接话。主模型即使被唤醒也可以选择不回，群聊里自然保持静默。处理中到达的多条新消息（例如连续 @ 或高频发言）会再等一个短窗口，统一插入当前回合。后台反思会根据群聊和判断模型统计自行调整关键词，对话模型也可以通过 `ouk_group_triggers` 增删改查当前群触发词。群成员表达“什么值得回答、什么不用回”之类的长期偏好时，对话模型会把它们记在群目录下的短交接文档 `handover.md`（通过 `ouk_handover` 读写，最多 2000 字），判断模型在唤醒前会读取；设置页的记忆页和用户页也会列出群组（分别标为“群组 · 群名”和“群聊 · 群名”），群组可以像用户一样编辑原文记录、长期记忆和条目记忆，也可以从用户页或 `/delete` 命令删除内核群记录（会清理群会话、日程、记忆和工作区；群成员和平台群本身不受影响），但不能合并。内核设置页「群聊」分类可调整等待时间，所有设置分类默认折叠。
- **日程**：定时或周期消息，到点由内核唤醒模型，按当时情况决定说什么（也可以选择不说）；主动唤醒会以该用户最后一次发言所在适配器的会话为准，模型在思考中途说出的文字也会先发出，不会被最终静默标记吞掉。
- **命令**：命令前缀由适配器自己声明（Delta Chat 当前是内核 `/`、适配器 `//`）；命令和命令回复都不进原文记录。群内命令必须点名或引用机器人，例如 `深酱，/help` 或 `@深酱 /help`；第二层命令判断模型识别具体命令后，由内核校验命令存在性和主人权限，再执行并直接回复。未点名的命令不会执行。
- **删除用户**：设置页「用户」Tab 每张用户卡片有删除按钮，第一次点击进入确认，第二次选择“仅删适配器联系人”或“适配器 + 内核都删”才开始；群聊卡片则只有“删除群聊”，只删内核群记录（群会话、日程、记忆和工作区），不会通知适配器删除联系人或解散平台群，群成员保持不变。聊天里的 `/delete` 同样先预览、再带 `confirm` 执行。内核删除用户时会通知该用户绑定的适配器删除对应联系人，并清理会话、日程、群成员引用和人员目录。
- **适配器**：设置页里逐个开关；内核总开关关掉时所有适配器暂停，打开后按原开关恢复。单个适配器初始化失败或工具注册冲突会记录审计并跳过，不会拖垮内核和其他适配器。DSH IM 桥接只接管没有在 DSH IM 里配置分派 agent 的机器人（没有 `dispatch` 的接纳规则）；已配置分派会话的机器人仍由 DSH 自己回答，Ouk 不抢消息。桥接支持文本和媒体附件收发；QQ 平台额外支持撤回、群管理和真实 @成员，已读、输入中、联系人和 RPC 仍未开放。

## 命令

命令前缀由适配器声明，内核不内置任何前缀。Delta Chat 适配器当前声明内核命令用 `/`（也接受全角 `／`），适配器命令用 `//`（也接受 `／／`）；DSH IM 适配器声明内核命令用 `/`（也接受全角 `／`，另支持 `!`/`！` 作为避开 DSH IM 自身命令的备用前缀），没有自己的适配器命令。下表按 Delta Chat 的前缀书写。

| 命令 | 作用 |
|---|---|
| `/help` | 内核命令列表 |
| `/status` | 内核、适配器、用户、主人的状态 |
| `/pair` | 生成 60 秒有效的六位配对码（设置页「核心」卡片显示；未过期前重复执行保持同一码） |
| `/pair <六位码>` | 用有效配对码把自己绑定为主人 |
| `/unpair` | 解除主人绑定（不会自动生成新配对码） |
| `/merge` | 生成 60 秒有效的跨适配器合并匹配码（每个用户同时只有一个未过期码） |
| `/merge <六位码>` | 在另一个适配器上输入匹配码，把两个用户合并成一个人 |
| `/whoami`、`/people`、`/memory`、`/move` | 身份、用户列表、记忆概览、把消息挪到另一个会话 |
| `/delete [adapter] <用户>`、`/delete confirm [adapter] <用户>` | 删除用户：先预览，确认后执行；带 `adapter` 只删适配器联系人，不带则两边都删 |
| `//help`、`//relay`、`//status`、`//delete` | Delta 适配器自己的命令 |

以已声明的内核前缀或适配器前缀开头、但未命中的命令，会回答对应范围的帮助，不会落到模型；没有声明 `commandPrefixes()` 的适配器不会触发命令。设置页「适配器」Tab 的每张适配器卡片会显示当前适配器声明的内核前缀和适配器前缀（适配器尚未启动时显示“启动后显示”）。

## 工具

内核工具（`lib/tools.js`，主人可用）：`ouk_status`、`ouk_note`（记忆支持 add/replace/remove；群聊可用 `about` 指定成员/群）、`ouk_group_triggers`（仅群聊：增删改查当前群触发词）、`ouk_handover`（仅群聊：维护交给判断模型的短交接文档）、`ouk_recall`、`ouk_say`、`ouk_end_turn`、`ouk_wakeup`、`ouk_schedule`、`ouk_schedules`、`ouk_schedule_cancel`、`ouk_prompt`、`ouk_session_search`、`ouk_evolve`（show/note/forget/reflect）、`ouk_self`、`ouk_move`、`ouk_delete`、`ouk_start`、`ouk_stop`、`ouk_archive_sessions`、`ouk_workspaces`、`ouk_send_file`、`ouk_migrate`、`ouk_rpc`。`ouk_self` 可修改 Ouk 的显示名、头像和人设；名字会同步到实现 `syncDisplayName` 的适配器，头像写入 `~/.dsh/ouk/avatar.png` 并通知实现 `syncAvatar` 的适配器（Delta Chat 会更新账号名称与头像）。每次保存配置时也会检查 `avatar.png` 的 SHA256，变化就主动同步一次。

Delta 适配器自己的工具：`ouk_contacts`、`ouk_relay`、`ouk_owner`、`ouk_delta_status`。适配器工具由内核挂载并套主人闸门，适配器不自己判断权限。

## 数据

| 路径 | 内容 |
|---|---|
| `~/.dsh/ouk/state.json` | 人、身份、会话、历史、记忆、日程、适配器开关 |
| `~/.dsh/ouk/settings.json` | 设置页写下的值 |
| `~/.dsh/ouk/audit.jsonl` | 审计日志（排查问题先看这里） |
| `~/.dsh/ouk/avatar.png` | Ouk 自己的头像（`ouk_self` 修改；适配器可同步） |
| `~/.dsh/ouk/people/<personId>/` | 该人的工作区、记忆、头像 |
| `~/.dsh/ouk/evolve.md` | 主人的全局行为教训（≤1200 字，只由主人会话或主人手动整理写入） |
| `~/.dsh/ouk/skills/drafts/` | 技能草稿（`evolveSkills` 默认关；主人确认后才会提升） |
| `~/.dsh/ouk/adapters/delta-chat/` | Delta Chat 账号数据库与 RPC 目录 |

## 开发与测试

```bash
node --test test packages/delta/test packages/dsh-im/test   # 单元测试
node --test test/api.test.mjs          # 只跑设置页接口
```

适配器开发看 `skills/ouk-adapter-dev/SKILL.md`（也装在全局 `~/.dsh/skills/`），接口细节看 `docs/ADAPTER-CONTRACT.md`。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构：职责、流水线、身份/权限、记忆、数据布局、设置页、决策记录 |
| [docs/ADAPTER-CONTRACT.md](docs/ADAPTER-CONTRACT.md) | 适配器契约：接口、工具、命令、配对、六条硬规则 |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 开发：环境、结构、测试、加适配器、调试与踩坑 |
| [docs/RELEASE-2.0.md](docs/RELEASE-2.0.md) | 发布检查单：安装、迁移、回滚 |
| [TASKS-ouk.md](TASKS-ouk.md) | 任务清单与后续增强 |

## License

MIT
