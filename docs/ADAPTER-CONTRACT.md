# Ouk 适配器契约

> 内核像 OpenGL，适配器像显卡驱动：**外部世界的一切差异都消化在驱动里**，内核只认下文的通用对象。
> 判断一条代码该放哪：出现任何产品名（Delta Chat、QQ、微信、Telegram）、任何厂商 RPC 方法名、任何界面文案 → 属于适配器。

## 1. 内核只认这些对象

| 对象 | 内核字段 | 适配器怎么交 |
|---|---|---|
| **人** | `personId`、`name`、`address`、`isOwner`、`memory`/`longMemory`、`memories`、`lessons` | `resolvePerson({adapterId, address, name, fingerprint})` 或随 `receiveMessage` 一起给 |
| **会话** | key=`adapterId:chatId`、`name`、`isGroup`、`platform`、`address`、`personId`、`history[]`、`historySeq`、`memoryUpto`、`mood` | `core.ensureConversation({adapterId, chatId, name, isGroup, platform, personId})`，或让 `receiveMessage` 自动建；群聊的 `personId` 由内核指向群实体；`platform` 是提示词里的当前聊天平台名称（如 `QQ`、`飞书`） |
| **群聊** | `kind:'group'`、`members[{personId,externalId,name,address}]`、独立 `longMemory`/`memories`/`lessons`、工作区 | 内核按 `adapterId+chatId` 自动创建稳定实体，不出现在主人的用户列表或合并目标中，但会以“群聊 · 群名”出现在设置页用户列表、以“群组 · 群名”出现在记忆页；适配器在 `chat.members` 上报成员（能拿到时） |
| **消息** | `text`、`senderId`、`senderName`、`ts`、`messageId`、`quote`、`mentions[]`、`attachments[]`、`sticker`、`viewType`、`addressed` | `core.receiveMessage({adapterId, chat, message})`；`message.addressed` 表示是否直接点名机器人（群聊必报） |
| **附件** | `path`、`name`、`mime`、`bytes` | 先落到 `dataDir/inbox`，路径随消息给；内核再复制进发送者的 workspace；群聊同时复制到群 workspace |

内核负责：会话/人的持久化、历史与记忆压缩、提示词、调度与唤醒、回复拆条（**发几条由内核决定**）、主人闸门、工具挂载。适配器负责：连上外部网络、收发原语、把厂商消息翻译成上表、把“已读/正在输入/删除”等动作翻译成厂商调用。

### 群聊语义

- 一个群既是会话的聊天对象，也是**独立实体**：内核在内部以 `kind:'group'` 保存它（自己的长期记忆、结构化记忆、教训和工作区），`conversation.personId` 指向群实体；每条消息的 `normalized.personId` 和历史的 `personId` 仍是真实发送者（普通 `person`）。
- 适配器必须上报 `chat.isGroup`；群聊时尽量上报 `chat.members`（`{id, name, address}` 数组）、`message.addressed`、带名字/地址的 `message.mentions`；`message.quote` 的 `authorId`/`author` 也用于区分说话人。机器人自己不应放进 `members`。
- **未点名的群消息也要转发**给 `core.receiveMessage`，不能丢弃：内核把它当上下文和记忆。`addressed:false` 时提示词会说明“这次没人直接叫你，通常保持安静”；是否回复仍由模型决定。
- 群聊第一层过滤和第二层判断会读取待处理消息的图片速览：桥接只负责把图片作为附件落进 inbox 并保留在历史中，内核会用低档模型看一次 768px 缩略图生成不超过 120 字的速览并缓存；速览不是平台消息内容，只作过滤参考。主模型若被唤醒，仍通过 `read_image` 读取原图。
- 群聊提示词会带上群成员、当前发言者、是否被点名、群关系、其他成员的相关记忆和群交接文档（`ouk_handover` 维护，供第一层过滤和第二层判断参考，可记录长期偏好和等待中的回复）；成员事实与群关系由群反思维护。群组的原文、长期记忆和条目记忆可在设置页编辑，群组不能合并。适配器不需要自己判断记忆写到哪里。
- Delta Chat 没有可靠的原生 @ 提及结构：Delta 适配器把正文中出现机器人当前显示名（`core.displayName()`，以及适配器配置的 `displayName`；纯英文名按词边界匹配）视为直接点名，设置 `addressed: true`，不需要输入 `@`；引用机器人消息和可用的结构化 mentions 仍照常识别。
- 群实体不参与主人绑定和合并；它可以出现在设置页的用户列表和记忆页中，并可从用户页或 `/delete` 删除内核群记录（群会话、日程、记忆和工作区），删除不会调用适配器的联系人删除，也不会解散平台群或改动群成员。

### DSH IM 桥接语义

- `packages/dsh-im` 是第二个内置适配器（`dsh-im`，插件条目 `dsh-ouk-dsh-im`）。它不直接连接 QQ，而是监听 DSH IM 的 `im/message` waterfall，用 `core.receiveMessage` 交给 Ouk，再用 `ctx.im.send` 回复；QQ/飞书等平台由 DSH IM 的 connector 提供。
- 只接管 `event.source.dispatch` 不存在的来源：机器人在 DSH IM 里没配置分派 agent 时由 Ouk 回答；配置了 `dispatch` 的机器人继续由 DSH 处理，桥接调用 `next()` 让出消息。监听用 `prepend:true` 注册，尽量先于 DSH 的 session-commands 处理接管聊天；同一消息重派时由 Ouk 的 `adapterId+chatId+messageId` 去重。
- `chat.id` 用 `message.chat.key`（含 bot id，避免不同机器人串会话），`sender.address` 用 `message.sender.id`；`chat.isGroup` 对 `group`/`topic` 为真，`chat.platform` 取 `event.bot.platform` 的显示名（`qq` → `QQ`，`lark`/`feishu` → `飞书`）。群成员优先用 `ctx.im.members` 分页读取（跟随 `next`，最多 10 页）并排除机器人自身，失败时回退到消息里被提及的用户和当前发送者；当前事件的 sender/mentions 新名字会覆盖缓存旧名，QQ 群内昵称（`member_nickname`）在发言、被提及和引用时优先于普通昵称；`addressed` 取 DSH IM 的 `message.addressed`。QQ 全量群消息里机器人自身 mention 的群内 openid 可能与 `event.bot.selfId` 不同：适配器同时按 `bot.selfId`/`unionOpenid`/`user.id` 以及 `isBot` + `bot.user.name` 识别自身，把它从 mentions/成员中排除、把正文中的 `@openid` 换成可读 `@名字`，并将这种消息视为 `addressed`，从而能触发群内命令和立即回复。入站 `message.quote` 会转成 Ouk 的 `{text,messageId,authorId,author}` 并保存在历史中（即使引用的是图片等非文字消息也保留作者）；引用对象是机器人自己的消息时同样视为 `addressed`，群聊默认会在判断模型上下文中看到回复关系和最近的机器人发言。适配器发送时仍优先使用显式 `replyTo`，否则使用 QQ 被动回复 referrer。
- DSH IM 会把 `@bot /command` 解析到 `message.command`（`message.text` 仍含提及）；桥接在 `command` 存在时重建 `/${name}${rawInput}` 作为 Ouk 文本，否则用 `message.text`。桥接声明内核前缀 `/`、`／`、`!`、`！`，没有适配器命令（DSH IM 的 session-commands 若先接住 `/help`、`/status`，可用 `!help`、`!status` 绕过冲突）。`send` 调用 `ctx.im.send(chatId, content, options)`：显式 `replyTo` 时用 `{ quote: replyTo }`；否则 QQ 群聊使用该群最近一条入站事件的 `referrer`（5 分钟内）作为 `{ referrer }`，使模型回复、命令回复和流式分条都走 QQ 被动回复；群聊中支持 mention 的适配器（`capabilities.mentions`）会在群上下文成员的显示名后给出内核 personId；AI 使用 `[@<personId>]` 占位符，桥接按当前群会话把内核 personId 映射到平台 `externalId` 并转成 DSH IM 的 at-user 元素；未匹配的占位符保持原文。即使连接器 `markdown` 配置为 false，发送带 at 的消息时也会临时把 QQ bot 的 `config.markdown` 置为 `true`，发送或回退后恢复原值（DSH QQ adapter 的 `modeOrder` 每次实时读取该配置，不依赖宿主 `mentionMarkdown` 补丁）。若 QQ 应用没有 markdown 权限导致发送失败，桥接记录 `adapter.dsh_im.mention_failed` 并自动回退为不含 at 的纯文本；at 节点同时带 `name`，纯文本降级显示 `@名字` 而不是平台 id。普通消息仍按原模式发送。该路径仍依赖 DSH QQ adapter 的 `member_nickname`、`members()` 和实时 `modeOrder`，升级 DSH 后需确认。`capabilities.files`、`capabilities.mentions` 为 true，其余 `typing/readReceipts/contacts/rpc/reactions` 为 false。入站媒体通过 `ctx.im.media.readFile(chatKey, '#seq.index')` 下载到 `~/.dsh/ouk/tmp/dsh-im-inbox` 后再由内核落到发送者 workspace（群聊还落一份到群 workspace）；下载时会在串行队列中临时把 DSH IM 的 `media.maxBytes` 提升到 50MiB 并重建其缓存 fetcher，读取后恢复，以便接收较大视频和文件。只有媒体的消息会以 `[图片]`、`[文件 名字]` 等占位文本进入 Ouk。QQ 入站 message 的 `content` 中若有 `raw` 且 `platform=qq,type=ark` 的节点，桥接会把 `ark_data` 的可用字段转成 `<qq-card>` XML 追加到文本（转义并限制长度，不暴露其它 raw 事件里的 token）；没有 `ark_data`、只有“请使用新版手机QQ进行查看”占位提示的卡片会标明正文不可用。`sendFile` 读取本地文件后以 `data:<mime>;base64,...` 构造 DSH IM 媒体元素发送，并沿用 QQ 被动回复 referrer。
- 当前 DSH IM 服务未安装或未启用时，内置适配器仍能启动并显示“等待 DSH IM 服务”，不拖累 Ouk/Delta Chat；`send` 会明确报服务不可用。
- DSH IM 桥接注册两个仅主人可用的 QQ 工具：`ouk_message_recall`（撤回当前会话最近自己发出的消息或指定 messageId）和 `ouk_group_admin`（入群申请列表/审批、禁言查询/设置/解除、批量移除群成员）。工具直接调用 QQ API（`ctx.im.bot(chatId).api`），要求机器人为 QQ 群管理员并取得平台授权；禁言最长 30 天，成员批量操作按 20 人分批，平台错误原样返回。非 QQ 平台会对群管理动作报错；工具由插件直接 `ctx.tools.register` 注册，并在 execute 内用 `core.isOwnerExecution(exec)` 做主人闸门。
- 主动回复：QQ 群聊在被动窗口内优先使用最近一条入站事件的 referrer 作为被动回复；没有可用入站上下文或窗口已过期时，发送不带 referrer/quote，按 QQ 规则属于主动消息，受平台主动消息权限与配额限制（被动窗口：群 5 分钟/5 条，单聊 60 分钟/4 条）。平台拒绝时错误会抛出/记录，不做静默降级。

## 2. 适配器接口

```js
{
  id, displayName,
  capabilities: { files, mentions, typing, readReceipts, groups, contacts, rpc, reactions },
  brief() -> string,          // [Transport] 段落，写“本传输是什么、模型怎么用它”，不许写进内核
  tools() -> ToolDef[],       // 本传输专属工具（access:'owner' 默认，'friend'|'both' 放开）
  commands() -> CommandDef[], // 本传输专属命令
  commandPrefixes() -> { kernel, adapter }, // 可选；不声明则本适配器的消息不识别任何命令
  async start({core}), async stop(),
  async syncDisplayName(name), // 可选；内核 settings.displayName 改变时调用
  async syncAvatar(file), // 可选；内核头像改变时调用，file 为内核 avatar.png 绝对路径
  async deleteUser({personId, name, identities, fingerprints}), // 可选；删除本适配器里该用户的联系人
  async send({chatId}, {text, replyTo}),
  async sendFile({chatId}, {path, caption}),
  async typing({chatId}, on) / markRead({chatId}, ids) / deleteMessages({chatId}, ids),
  async recallMessages({chatId}, ids), // 可选；撤回/为所有人删除机器人自己发出的消息；未实现时内核退回 deleteMessages
  rpcCall(method, params) / rpcHelp / rpcWrites[]  // capabilities.rpc
}
```

`tools()` 由内核挂载并套 owner 闸门（`lib/adapter-tools.js`），适配器不需自己判断谁是主人。单个工具注册失败会写 `adapter.tool_failed` 审计并继续；单个适配器初始化失败会写 `adapter.instantiate_failed`，不影响内核和其他适配器启动。

## 3. 硬规则

1. **内核不出现产品名。** 提示词里只有 `{{transport}}` + `[Transport]`（来自 `brief()`）；`bindOwner` 不默认任何适配器。
2. **适配器不碰历史。** 不读也不写 `state.json`；回声去重、轮询游标、临时文件都在适配器自己的 `dataDir`。
3. **拆条归内核。** 内核传进来的 `text` 原样发出去：一次 `send()` 只发一条气泡，**不按换行、空行或长度拆分，也不合并**。
   “这句话先发、那句话后发”是内核的决定（子智能体在工具调用前后各说一段，内核就各发一条）；
   适配器连“要不要分成多条”都不判断。`packages/delta/test/transport.test.mjs` 里有一条用例专门钉这个。
4. **厂商工具必须走 `tools()`。** 例如 `ouk_relay`、`ouk_contacts`、`ouk_delete`；内核不 import 厂商代码。
5. **能力声明即契约。** `capabilities` 里为 false 的能力，内核不得调用；适配器也不得假装支持。
6. **只读 RPC 给别人，写操作只给主人。** 适配器声明 `rpcWrites` 白名单，内核按会话主人身份放行。

## 4. 当前实现状态

见 `TASKS-ouk.md`：内核侧（人/会话/历史/记忆/调度/工具挂载/主人闸门/传输中立提示词）已具备；Delta 适配器已实现 `send/sendFile/typing/markRead/deleteMessages/deleteUser/rpcCall`；DSH IM 适配器（`packages/dsh-im`）已实现文本收发、群聊 `members`/`addressed` 映射、DSH IM 命令重建、QQ 消息撤回、QQ 群管理和 @ 成员转换；**缺**的是把 1.x 的适配器工具（relay、welcome、pair、delete、move、send_file 指令）搬进 `packages/delta`，以及直接 QQ/微信传输骨架。DSH IM 适配器支持文本与媒体附件，仍不支持输入中、已读、联系人和 RPC（QQ 群管理还需平台权限）。

## 工具、命令与配对

适配器可以自带两类东西，内核只负责“挂上去”和“把门”：

**工具**（模型可调）：`adapter.tools()` 返回工具定义数组。内核用 `mountAdapterTools` 挂载，默认 owner-only，工具定义里写 `access: 'friend' | 'both'` 才对好友开放；`detach` 时自动卸载。

**命令**（人打的字）：`adapter.commandPrefixes()` 返回 `{ kernel, adapter }`，每项是一个前缀字符串或字符串数组，例如 `{ kernel: ['/', '／'], adapter: ['//', '／／'] }`。内核不内置任何前缀；`runCommand` 只按当前会话适配器声明的 `kernel` 前缀解析内核命令、按 `adapter` 前缀解析适配器命令。适配器命令由 `adapter.commands()` 返回 `{name, aliases?, description?, ownerOnly?, run({core, conversation, person, arg, prefix})}`，默认 owner-only；内核的 help 命令列出当前适配器前缀下的内核命令，适配器 help 显示它自己的命令。命令文本不进对话历史，也不触发子智能体。设置 API 的 `state.adapters[].commandPrefixes` 暴露规范化后的 `{ kernel, adapter }` 数组，适配器卡片据此显示前缀；已注册但尚未启动的 factory 适配器为 `null`。

**配对**：内核提供 pair / pair 六位码 命令（`lib/pairing.js`；在 Delta Chat 下写作 `/pair`）。执行 pair 才生成 60 秒有效的 `state.pairCode`（设置页显示，不在聊天里泄露），错误 5 次锁 10 分钟；启动不会自动生成。跨适配器合并用户由内核 merge 命令提供（`lib/merge.js`；Delta Chat 下写作 `/merge`），同样是 60 秒匹配码。这些命令都是内核的，不是适配器的——任何适配器都不需要自己实现“谁是主人”或用户合并；聊天文案使用当前适配器声明的前缀。

**身份**：`person.identities[]` 记录 `{adapterId, address}`，`person.fingerprints[]` 记指纹；适配器只负责把 transport 的地址/指纹交给 `core.receiveMessage`，谁是主人由内核判定。已知人物再次上报时，内核会用适配器最新的非空 `name` 刷新 `person.name`。

**显示名与头像**：内核 `settings.displayName` 是机器人名字的权威来源；适配器启动时用 `core.displayName()` 同步自己的账号显示名。若适配器实现可选的 `syncDisplayName(name)`，内核在设置保存时会调用它（失败只记审计，不影响设置保存），Delta Chat 用该方法更新当前账号的 `displayname`。内核头像固定为 `~/.dsh/ouk/avatar.png`，`ouk_self { avatar }` 会先写入该文件，再调用适配器可选的 `syncAvatar(file)`；另外每次保存内核配置时都会计算 `avatar.png` 的 SHA256，与上次同步的哈希不同才调用 `syncAvatar`（文件不存在时跳过，同步失败只记审计并留待下次保存重试）。Delta Chat 用该方法设置 `selfavatar`，并在启动时优先读取内核头像。没有对应平台接口的适配器无需实现（DSH IM/QQ 桥接支持文本和媒体附件）。

**删除用户**：内核的设置页和 `/delete` 命令都要求二次确认，范围可选择只删适配器联系人（保留内核用户、记忆和会话）或适配器与内核两边都删。适配器实现可选的 `deleteUser({personId, name, identities, fingerprints})`，只处理传入的、属于本适配器的身份，返回 `{deleted, missing, error?}`；内核汇总各适配器的结果，某个适配器不支持、未运行或失败不会阻止其它适配器和内核清理。删除内核用户或群聊时，内核会清理直接会话、对应日程、群成员引用、进化状态和人员目录，但会先把人员记录、会话、日程、群成员引用和目录内容移入设置页回收站；保留天数由内核设置页「基础」的 `trashRetentionDays` 控制（默认 7 天），到期自动永久删除，回收站也支持恢复和立即永久删除。删除合并用户组的用户时内核要求明确选择单个成员或整个合并组；合并用户可通过 `core.splitPeople` 分离并保留合并期间的资料。Delta Chat 用 `get_contacts` 按地址找到联系人，再调用 `delete_contact`。
