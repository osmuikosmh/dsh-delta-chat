# 大肥鱼 / Ouk · 2.0

2.0 是正式版：一个**内核**（人、会话、记忆、心情、提示词、设置页）加若干**聊天适配器**（Delta Chat 已自带，QQ/微信同理可接）。升级与安装见下面「安装到 DSH」。

### 文档

| 文档 | 内容 |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 2.0 架构：流水线、身份/权限、记忆、数据布局、设置页 |
| [docs/ADAPTER-CONTRACT.md](docs/ADAPTER-CONTRACT.md) | 适配器契约：接口、工具、命令、配对、6 条硬规则 |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 开发文档：怎么跑、怎么测、加适配器/工具/设置、调试与踩坑 |
| [TASKS-ouk.md](TASKS-ouk.md) | 2.0 任务清单 |
| [docs/RELEASE-2.0.md](docs/RELEASE-2.0.md) | 发布检查单：装到某个 profile 的具体步骤、迁移、回滚 |

## 安装到 DSH

最小可用的做法（以 `~/.dsh/profiles/web` 为例）：

1. 依赖里加两个本地包（`dsh-ouk-core` 自带 `cordis.patch.yml`，会把内核和 Delta Chat 适配器一起插进去）：

   ```jsonc
   "dependencies": {
     "dsh-ouk-core": "link:/path/to/dsh_ext/packages/core",
     "dsh-ouk-delta-chat": "link:/path/to/dsh_ext/packages/delta"
   },
   "dsh": { "profile": { "bundles": [ ... , "dsh-ouk-core" ] } }
   ```

2. 从 `bundles` 里**删掉旧的 `dsh-delta-chat`**（1.x 单体插件）。两个一起装会有两个适配器抢同一个 Delta 账号。
3. 重启 DSH。首次启动若看到旧的 `~/.dsh/delta-chat/`，会把状态、工作区、提示词、头像、审计复制到 `~/.dsh/ouk/`（源目录不动；可以先 `ouk_migrate` 看计划）。
4. 打开设置页：只应有 `Ouk core` 一张卡，里面五个 Tab（核心 / 用户 / 提示词 / 记忆 / 时间 / 适配器）；Delta Chat 的卡片在「适配器」Tab 里，默认收起。

数据全在 `~/.dsh/ouk/`，换 profile 不换数据：同一台 DSH 上的任何 profile 只要装了内核，看到的是同一个人、同一批会话、同一份记忆。

2.0 把原来的单体插件拆成两层：

| 包 | 角色 | 装法 |
|---|---|---|
| `@dsh-ouk/core`（`packages/core`） | 内核：人、会话、记忆、心情、提示词、设置页。**不碰任何传输** | 必装 |
| `@dsh-ouk/delta-chat`（`packages/delta`） | Delta Chat 适配器：账号、收发、中转站、联系人 | 要聊 Delta Chat 才装 |

```bash
# 只装内核（设置页有 Ouk core，但没有能聊天的适配器）
pnpm dsh plugin add /data/data/com.termux/files/home/dsh_ext/packages/core
# 加上 Delta Chat
pnpm dsh plugin add /data/data/com.termux/files/home/dsh_ext/packages/delta
```

- 数据在 `~/.dsh/ouk/`：`state.json`、`people/<personId>/{workspace,memory}`、`prompts/`、`audit.jsonl`、`adapters/delta-chat/`（账号数据库）。
- 第一次运行如果检测到旧的 `~/.dsh/delta-chat/`，会**复制**过去（源目录不动）：`chats` 按 `delta-chat:<chatId>` 变成 `conversations`，好友按地址变成 `people`，主人的多个地址合并成一个人。可以先看计划：`ouk_migrate`（默认 dryRun）。
- 工具前缀从 `delta_chat_*` 改成 `ouk_*`；旧名仍注册为别名，配置 `legacyToolNames: false` 可关。
- Delta Chat 自己的东西只有适配器知道：`ouk_relay`（中转站）、`ouk_contacts`、`ouk_owner`（主人/指纹）、`ouk_delete`、`ouk_move`、`ouk_delta_status`。内核只认 `adapter.relays()/contacts()` 这些方法。

### 用户与记忆（内核所有）

内核维护唯一的用户表：`people` + `identities`。身份是 `(adapterId, address)`，一个人可以有多个身份；主人是 `isOwner` 标记，在**内核里绑一次**，所有适配器都认。适配器收到消息后调 `resolvePerson({adapterId, address})` 得到 `personId`，跨适配器同一人用 `linkIdentity({personId, adapterId, address})` 合并。

记忆跟着**人**走（state v3）：`person.memory` / `person.memories` / `person.longMemory` 是共享的，对话（conversation）只保留该传输的原文和 `memoryUpto` 水位。这样在 Delta Chat 里聊过的事，换一个适配器接上同一个人，记忆还在。

### 1.x → 2.0 工具对照

| 1.x（`delta_chat_*`） | 2.0（`ouk_*`） | 归属 |
|---|---|---|
| start / status / stop | 同 2.0 由插件生命周期管；`ouk_status` 查状态 | core |
| note / recall / say / end_turn / prompt / rpc | 同名 `ouk_*` | core（`lib/tools.js`） |
| schedule / schedules / schedule_cancel / wakeup | 同名 `ouk_*` | core（`lib/schedule.js`） |
| session_search / self / evolve | 同名 `ouk_*` | core |
| memory（`ouk_memory`） | 记忆由 `MemoryKeeper` 自动压缩，读用 `ouk_recall` | core |
| — | 引用、@、贴纸随消息进入转写；附件落到 `inbox/`；已读回执与输入状态由适配器实现 | 适配器 + core |
| relay / send_file / owner / delete / move / contacts | 同名 `ouk_*` | delta 适配器 |
| rpc / `ouk_rpc` | `ouk_rpc`：调用适配器原生 RPC，描述由适配器提供；好友只读 | 各适配器 |
| send_file | `ouk_send_file`（默认发主人最近会话） | delta 适配器 |

2.0 里旧名同样注册为别名（描述前标「（旧名，等价于 ouk_xxx）」），`legacyToolNames: false` 关掉。

### 设置页验证（手动）

```bash
# 别停当前 3080 的服务，另起一个端口验证 2.0 的界面
dsh --profile web   # 或任意已装好 dsh-ouk-core 的 profile
```

设置页只应有 `Ouk core`（状态/提示词/记忆/时间/适配器五个 Tab）；适配器卡片嵌在「适配器」Tab 里，默认收起。换成没有 delta 的 profile 时，该 Tab 显示「还没有适配器」。

### 冒烟/端到端

```bash
# 单元测试（145 条）
node --test packages/core/test packages/delta/test

# 真实 profile 装载：~/dsh/profiles/ouk-e2e 已把两个包 link 进来
dsh --profile ouk-e2e --dump-config | grep ouk
dsh --profile ouk-e2e "只回复 boot-check"   # 启动日志里不应有 “did not activate”
```

`dsh --profile ouk-e2e` 能用就说明两个插件能真实装载（exports、cordis patch、工具 schema 都对）。

### 从 1.x 切过来

1. 停掉旧的：`/delta_chat_stop`（1.x 命令）
2. 把 profile 的依赖从 `link:.../dsh_ext` 换成 `link:.../dsh_ext/packages/core` + `link:.../dsh_ext/packages/delta`
3. 重启 DSH；首次启动自动迁移，`~/.dsh/delta-chat` 原样保留
4. 设置页会看到 `Ouk core`（五个 Tab），Delta Chat 的卡片在「适配器」Tab 里（默认收起）

1.x 的说明留作参考（工具名均为旧名）：

让 DSH 变成一只住在服务器鱼缸里的胖鲸鱼，用自己的 Delta Chat 账号和好友像真人网友一样聊天。

## 它做什么

- 首次 `delta_chat_start` 时自动向 chatmail 中转站申请一个新账号（随机地址 + 随机密码，密码只留在 Delta Chat 自己的数据库里）。
- 生成一张邀请链接；朋友在 Delta Chat 里打开链接、完成加密握手后，就能和“大肥鱼”聊天。
- 收到消息立刻想、立刻回，不再故意等几十秒；仍然拆成 1～4 条短消息，会接梗、会吐槽、会困、会摸鱼。
- 消息一读到就回已读回执；如果它还在憋上一条的回复，你中间又发消息，它会先插一句“等下，我字还没打完”，再接着回。
- 内核二进制不随插件走：按平台从 `@deltachat/stdio-rpc-server-*` 安装，真正跨平台。
- 每条消息都交给后台子智能体处理：需要事实/时效信息时，它自己调用 `web_search` / `web_fetch`，不再靠提示词预判“要不要搜”，把结果自然融进聊天。
- 动手前先自审：非主人的会话只开放联网搜索/抓网页，shell、文件读写、系统命令一律被硬性拦下。
- 支持主动搭话：每 20 分钟醒来判断一次，挑最久没说话的那个会话看看要不要开口；主人和朋友用同一套判断，只是回复形式不同（可关）。
- **小号记忆同步**：好友说「B 是我的小号，同步记忆」时，它不会直接信——先给 B 发一个 6 位确认码，B 回 `/sync 码` 确认后才把两个地址合成一个人：共用长期/短期记忆和最近聊天记录，之后跟谁聊都算同一个人。主人自己说这句话则直接同步，不用确认。发 `/unlink` 解开。
- **思考中途也能说话**：一轮还没干完时想先回一句（报进度、回答插进来的问题），它调用 `delta_chat_say` 立刻发出，不用等整轮结束；最终回复再另外发，不重复。子智能体在等模型时收到的插话会以 `steer` 送进当前回合，下一次工具边界就能看到。
- **斜杠命令兜底**：消息以 `/` 开头但没匹配到任何真实命令时，不把原文丢给模型，而是回一张命令表（`/help`）。现有命令只有 `/help`、`/status`、`/sync`、`/sync 码`、`/unlink`、`/pair 码`、`/unpair`。
- **自己排定时消息**：说「20 分钟后提醒我」「每天九点叫我」，它用内置的 `delta_chat_schedule` 排一个唤醒点（`afterSeconds` / `atIso` / `everySeconds`）。到点才读当时的聊天记录、自己决定说什么——也可能觉得这会儿不合适就不说，不会把排的时候那句话死板地念出来。`delta_chat_schedules` 查、`delta_chat_schedule_cancel` 撤。朋友会话也能用（只能排在自己会话里），不用再自己写定时插件。
- **自己的时间**：每 `careEveryMinutes` 分钟（默认 20）它醒来一次，挑最久没说话的那个会话（主人和朋友同一套）——可以自己干点事（整理记忆页、翻工具目录、写笔记、查点自己好奇的东西），也可以搭话，也可以什么都不干。搭话只在真有事时发生。没有「安静多久才算合适」的门槛，也没有主动冷却，判断全交给它自己（提示词里明确写了「别硬找理由、别用『在吗』钓注意力」）。
- **同步邀请码**：嫌名字会重名，可以让它「给我一个同步码」（或直接发 `/sync`），它会回一个 6 位码（字母+数字、10 分钟、一次性）。把码发给对方，对方在聊天里发 `/sync 码` 就行——完全按地址认人，不靠昵称。
- **重启后自己回来**：DSH 关掉时它是在跑的，下次 DSH 一起来它就按上次状态自动上线（`autoResume`，默认开）。如果是异常关掉——内核崩了、进程被杀了——立刻重试一次，之后每 `retryEveryMinutes` 分钟重试一次，最多 `retryMax` 次（默认 30 分钟 × 8 次）。八次都起不来，它会尽力再用 Delta Chat 给每个好友发一条异常关闭的日志；连这个也发不出去就只留在 audit 里，不再无限重试。发 `/delta_chat_stop` 主动关掉的不会自动回来。
- **主人模式**：绑定一个主人邮箱后，只有主人的私聊命令会**无条件执行**，可用完整 DSH 助理能力——`bash`、读写文件、执行命令、联网搜索，并把真实 shell 输出回给你；其他好友仍然只能普通聊天。
- 聊天记录、账号状态、审计日志都在本地，不上传。
- 会看情况不回：对方只是「ok」「嗯」「收到」、发个表情、收尾附和，或者明确说“别回了”，它就不回——回不回由它自己判断，不用每条都应付。
- 能发文件：主人让发图片/文件时，它把真实文件发出去；收到的图片只当「（图片）」提示，看不到画面，会如实说看不见。
- 有心情：每聊完一次会留下一点情绪（被夸了有点飘、被冷落有点闷），存进 `state.json`，下次开口带着余味；放久了会自然淡掉，不会永远记仇也不会永远兴奋。
- 记忆像人一样分层：最近 16 条保留原文；更早的消息由专门的记忆子智能体压成“你记得的事”，分长期层（TA 是谁、关系、喜好、承诺、共同经历）、中期层（最近几周在聊什么）、短期层（寒暄琐事一句话带过或丢掉）。模型上下文不会随聊天变长而膨胀。

## 使用

在 DSH 里直接说：

```text
delta_chat_start
```

或者用斜杠命令：

```text
/delta_chat_start
```

第一次启动可能要 1～4 分钟（创建账号、连中转站）。启动完成后会返回：

- 账号地址（类似 `xxxxxxxx@chatmail.xx`）
- 邀请链接（`https://i.delta.chat/#...`）

把邀请链接发给朋友，让对方在 Delta Chat 里打开。对方加入后发第一条消息，大肥鱼就会开始回。

停止：

```text
delta_chat_stop
```

查看状态 / 再要一次邀请链接：

```text
delta_chat_status
```

## 会话标题

每次回复结束后，插件会用「插件判断用的模型」（设置页里那项，默认跟随聊天模型）把最近几句对话压成一句简介，写成 DSH 会话标题——工作区列表里看到的就是「聊抽血怕疼」「部署小服务器」这种，而不是 `delta-chat-owner-mx…`。标题最多 14 个汉字/6 个英文词，20 秒内不重复重算；命名失败只记 `session.title_failed`，不影响回复。

## 提示词与子智能体

- 硬编码的系统提示词（身份框架、工具自审规则、纯文本输出契约）在 `lib/persona.js`。
- 风格/人设提示词首次运行会从包内 `prompts/persona.md` 复制到 `~/.dsh/delta-chat/prompts/persona.md`，之后改的都是数据目录这份，升级插件不会覆盖；改完下一条消息就生效（按文件 mtime 热加载），不用重启服务。
- 实际发给模型的内容 = 硬编码系统提示词 + `prompts/persona.md` + 每条消息的用户提示词（压缩记忆、对方印象、当前心情、最近 16 条、当前时间）。`.md` 改完下一条新消息就会用新版本（旧子智能体在下一次对话时自动换新）。
- 主人和朋友共用一套纯文本输出契约：正文按空行分成几条消息；`[附件] 路径 | 说明` 发文件；`[记忆] 一句话` 更新印象；`[心情] 10～25 字` 更新心情；什么都不输出就是不回。解析在 `lib/persona.js` 的 `splitReply()`，三个标记行都不会发给对方。
- 想确认提示词到底有没有生效，直接调用 `delta_chat_prompt`（可带 `chatId`）：它会原样打印子智能体收到的系统提示词全文，以及该会话的压缩记忆和最近几条聊天。
- 聊天由真正的 DSH 子智能体完成：每个 Delta Chat 会话一个，服务启动后按需创建，`delta_chat_stop` 时全部销毁。
- 每个子智能体连续回答 20 次才换新会话（`sessionTurns` 可配，`0`=不换），上下文不会重复叠加；历史靠压缩记忆 + 最近 16 条承载，而不是把全部聊天记录反复塞进去。这样每次运行每个会话只新建一两个会话，不再每条消息都在侧栏留一条。
- 忙的时候再来一句，会直接插进正在生成的那一轮（`agent.steer()`，在下一个 step 边界被采纳），不会另起一轮、也不会先回一句“在听了”。插进去的这句如果那一轮最后没答上来（报错、超时、模型选择沉默），会自动重新排队，不会丢。
- 子智能体的工具面：朋友会话 `tools.restrict` 只留 `web_search` / `web_fetch`，再加一层 `tools.guard`（返回拒绝理由）兜底；主人会话不设限。

## 主人模式（完整 DSH 能力）

插件启动时如果还没有主人，会生成一个 6 位绑定码（`delta_chat_status` 可见）。用你自己的 Delta Chat 账号给大肥鱼发：

```text
/pair 123456
```

绑定成功后，你的私聊就会进入助理模式：可以叫它跑 `bash`、看目录、装东西、读写文件、搜网页，它会把真实结果回给你。其他好友仍然只是普通聊天，碰不到 shell。

也可以在 DSH 里直接调用工具绑定/解绑：

```text
delta_chat_owner address=you@chatmail.cc
delta_chat_owner clear=true
```

主人绑定只存一份：`~/.dsh/delta-chat/state.json` 里的 `ownerAddr`。设置页那一栏读写的就是这个值，留空保存=解绑并生成新的绑定码；配置文件里没有 `ownerAddr`，重启也不会把旧地址塞回来。

主人私聊里发 `/unpair` 也能解绑。主人的另一个号用 `/sync` 跟主人确认绑定后，那个号也按主人对待（同一个人，命令同样无条件执行）。**绑定前请确认这个 Delta Chat 账号只有你自己能登录**——主人模式等于把 shell 交给这个账号，邀请链接不要随便发给别人。

## 身份与指纹

- 主人和朋友都用 **Autocrypt 公钥指纹**（40 位十六进制）作为跨设备的身份键：换中继地址、重装、第二台设备只要还是那把密钥，就还是同一个人，记忆和工作区都连续。
- 地址与指纹都可用：`/delete <指纹>`（也接受邮箱）、`delta_chat_owner` 的 `fingerprint` 参数；地址变化会自动登记为别名（audit `key.alias`）。
- 联系人目录 `~/.dsh/delta-chat/users/<指纹>/`，升级时自动把旧的 `<地址>` 目录并入（`workspace.migrated`）。
- 设置页只填**主人指纹**即可，邮箱不再是必填项（绑定后会自动补一条地址别名，仅用于显示）。指纹拿不到时说明内核还没见过这个联系人，让它先发一条消息。

## 多中转站（一个账号，多个地址）

Delta Chat 的账号可以挂多个 transport：同一个“大肥鱼”在不同 chatmail 中转站各有一个地址，别人用哪个地址找它都能收到，回复从收到的那个地址发。老地址不会因为加新地址而失效。

- 主人可以在 Delta Chat 里发命令：
  - `/relay` —— 看现在有哪些地址、哪个是当前对外地址；
  - `/relay add nine.testrun.org` —— 在那个中转站申请一个新地址（几十秒到几分钟，要能连上对方的 SMTP/IMAP）；
  - `/relay login 地址 密码` —— 把一个已经在别处建好的邮箱挂成新地址（某些中转站不开放自动建号，用它）；
  - `/relay set 地址` —— 指定新朋友从哪个地址进来（新加的地址不会自动顶掉原来的）；
  - `/relay rm nine.testrun.org` —— 删掉那个中转站上的地址（最后一个不让删，删完就联系不上了）。
- 大肥鱼自己也能加：主人说“换个服务器 / 多加一个中转站 / 多一个备用地址”，它会调 `delta_chat_relay`（`action=add`，`target` 是域名）。好友不能用这个工具，中转站永远是账号级别、只有主人能动。
- 状态文本会显示 `中转站：N 个`，`/status` 里能看到每个地址。

## 提示词：中文原文 + 英文缓存

- `prompts/persona.md` 是你要编辑的中文原文。
- 模型实际读到的是英文版 `prompts/persona.en.md`：插件第一次需要时会调一次翻译（模型自己的额度），把英文写在缓存文件里，文件头记着来源文件的 `mtime:size`。
- 只有 `persona.md` 改动（mtime 或大小变化）才会重新翻译；没变就一直用缓存，不额外花钱。
- 翻译完成后所有子智能体会被回收，下一条消息就用新英文；缓存没生成前先用中文原文兜底。
- `limits.md` 不进系统提示词：它每次被拼在**用户消息的最后**，保证模型最后读到、且不会被 persona 淹掉。

### 每个人自己的提示词（`/prompts`）

在 Delta Chat 里直接发：

```
/prompts <type> <operator> <text...>
```

- `type`：`persona`（说话风格/人格）或 `limits`（硬性限制）
- `operator`：`get`（看当前生效的）/ `set`（写入）/ `reset`（改回全局）
- 不带参数或参数不全时会回一段帮助。

生效顺序（**上层覆盖下层**）：

1. `users/<工作区键>/persona.md`、`users/<工作区键>/limits.md` —— 该用户自己的
2. `prompts/persona.md`、`prompts/limits.md` —— 全局（数据目录，没有就用包内的）
3. 插件内置的默认文案

`set` 之后该用户的下一条消息起用新提示词（对应子智能体自动换新会话）；内容含中文时会在后台翻成英文再压缩，存成同目录的 `persona.en.md` / `limits.en.md`，模型读到的仍是英文。`reset` 只删自己目录里的覆盖文件，不影响全局文件。

## 自我与意愿

`prompts/persona.md` 末尾「自我 / 意愿怎么表现 / 你可以自己决定的事 / 别把自己困在模板里」几节，写的不是设定任务，而是给它一个位置：

- 提示词只是参照，人是长出来的——怎么说话、在意什么由它自己长，不靠条款规定；
- 它有自己的时间和偏好：没人找它时它在整理记忆、翻工具箱、发呆，而不是待机；
- 想说什么、帮不帮、什么时候安静，它自己定；拒绝要说出口，不装忙；
- 昵称、头像、自己的提示词可以自己改（`delta_chat_self`，主人限定），改完随口提一句即可。

## 像人一样打字

回复相关提示词（`lib/persona.js` 的规则、`prompts/persona.md` 的「打字习惯」）按“人打字”而不是“写文章”来约束：

- 一行一个念头、十来二十字，1–3 行；不写段落、不排比、不对仗、不在结尾总结升华，不用「首先/其次/总之」；
- 不铺垫、不复述问题、不列 1.2.3.、不用冒号引清单；具体名词和数字代替形容词；
- 不演共情（「我理解你的感受」），允许不完整句、允许没句号、允许只说半句，不用每条都反问。

这些不是“人设”，是输出格式；`limits.md` 里的短句要求与它同向。

## 心情与记忆的写法

心情不是一句备注，是一套简化的人类情绪模型（`lib/mood.js`）：30 多种情绪，每种带「衰减时长」和「行为倾向」。心情按 `<emotion> <1-5>/5: 原因` 记录，提示词会把它翻译成可执行的规则，例如「委屈 4/5 → 话短一点、有点疏离，但不刻薄」「开心 → 可以带一个颜文字、愿意接梗」。情绪会随时间淡掉（生气约 2 小时、难过约 12 小时），淡到一定程度就回到平静基线。


- 正文只发“要说的话”。心情、记忆不再写成 `[心情]`/`[记忆]` 标记（那样对方一句话就能诱导它“说出”内部状态），而是由模型调用工具 `delta_chat_note`：
  - `kind=mood, text=10~25 字带原因`
  - `kind=memory, text=一句话`
- 仍是文本标记的只有两个：`[不回]`（表示这条不回）和 `[附件] 路径 | 说明`（真的要发文件）。
- 旧标记仍能被解析（向后兼容），但提示词已经不再要求这样写。

## 从 dsh-memory 借来的三件事

1. **原文回查**：`delta_chat_session_search` 直接搜 DSH 落盘的会话日志（`~/.dsh/sessions/**/session.v4.jsonl.zstd`，用 `zstd -dc` 流式读，按时间倒序、15 秒预算、90 天窗口），路径、GUID、报错串这类逐字信息不用再靠记忆有没有存。主人专用；默认只搜这个插件自己的会话目录。
2. **触发词**：`delta_chat_note(kind="memory", triggers=["招标","OA日志"])` 给记忆挂关键词；对方提到时，回复前会多一段「记忆触发」提示（最多 4 条），不用它自己去翻。
3. **退化护栏**（`lib/agent-bridge.js`）：同一条回复原文重复 3 次、或单条里同一句重复 ≥8 次 → 立即 `cancel` 本轮（audit `reply.breaker`）；同一个工具连续失败 3 次同样停机。

## 自我进化（经验簿）

大肥鱼有一本写给自己的经验簿：`prompts/evolve.md`，一行一条「以后该怎么做」，每轮注入系统提示词（不占聊天记录）。

- 它自己在对话里学到规律时可以调 `delta_chat_evolve {action:"note", text:"..."}` 记一条；觉得过时了用 `forget` 删。
- 每 `evolveEvery` 条回复（默认 20，最短 6 小时一次）后台做一次 `reflect`：用工具模型回看最近 30 条对话，重写经验簿——加真正有用的、删没应验的、合并重复的，最多 12 条、`evolveChars` 字符（默认 1200）。
- 每次改动都写 audit（`evolve.note` / `evolve.forget` / `evolve.reflect`），旧版本留在 `prompts/history/`（最多 5 份），改坏了可以直接拷回来。
- 它还能改**这个人看到的自己**：`delta_chat_evolve action="persona"` 往 `users/<指纹>/persona.md` 的托管块里加一条（文件里你自己写的内容一字不动，托管块用 `<!-- self-evolve:start/end -->` 包着，只重写块内），`persona-forget` 删一条；该文件本来就优先于全局 persona，所以下一句就生效。旧版本留在 `users/<指纹>/history/`（最多 5 份）。
- 它写不了 `limits.md`，也不会碰记忆：经验簿只管「怎么做一个更好的自己」，人和事实归记忆系统。

## 配置

在 profile 的 `cordis.patch.yml` 里改 `dsh-delta-chat` 那一行的 `config`：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `displayName` | `大肥鱼` | Delta Chat 昵称，也会写进邀请链接 |
| `selfStatus` | 一条住在服务器鱼缸里的胖鲸鱼，专业摸鱼 | Delta Chat 签名 |
| `dataDir` | `$DSH_HOME/delta-chat` | 账号数据库、状态、日志目录；也可用 `DSH_DELTA_CHAT_DIR` |
| `binary` | 空 | 自定义 Delta Chat RPC 内核路径；留空则按平台用 npm 包里的二进制 |
| `maxAttachmentMb` | `50` | 收发的图片/文件大小上限 |
| `replyDebounceMs` | `1300` | 对方连发几条时，等多久合并回复 |
| `fallbackOnError` | `true` | 模型临时失败时，是否发一句很短的兜底话 |
| `proactive` | `true` | 是否主动搭话 |
| `careEveryMinutes` | `20` | 醒来判断「要不要说话」的间隔（主人和朋友共用） |
| `quietStart` / `quietEnd` | 未设置 | 可选的免打扰时段（本地时间）；默认不分昼夜，由它按聊天上下文判断 |
| `maxBacklogHours` | `72` | 启动时超过这么久的历史消息只读不回 |
| `memoryChars` | `3000` | 每个会话长期记忆（压缩后）的字数上限，约等于一个人几周内真正记住的内容 |
| `transcriptLimit` | `16` | 提示词里保留多少条最近原文，更早的进压缩记忆 |
| `sessionTurns` | `20` | 子智能体用满多少轮后换新会话；`0` 表示永不轮换（5 天不关服务也只用一个会话）；负数表示“软轮换”：大肥鱼判断这条消息和上文毫无关系就提前换新会话，但用满 `|值|` 轮一定换 |
| `seenPingSeconds` | `600` | 每隔多少秒给每个好友最后一条消息发一个空表情回执，让对方的「最后上线」保持新鲜；`0` 关闭。每次启动重新计时 |
| `continueText` | `继续` | 模型空转/没输出时，发给它的催促语 |
| `continueRetries` | `2` | 最多催几次；这些催促不计入 `sessionTurns` |
| `promptDir` | `~/.dsh/delta-chat/prompts/` | 风格提示词目录；留空用数据目录那份（首次从包内复制） |
| `agentCwd` | 空 | 主人模式下 DSH 助理的工作目录；空则用 `$HOME` |
| `agentMaxTokens` | `8000` | 子智能体单次回复的 token 上限 |
| `agentTimeoutSeconds` | `600` | 子智能体单次任务超时（秒），可在设置页改 |
| `recall` | 工具 | 主人可用 `delta_chat_recall` 在归档会话里搜索/取回旧聊天（朋友不可见） |
| `friendToolsDir` | `''` | 共享工具目录（留空 = `<数据目录>/tools`）：朋友可读、可按绝对路径执行，不可写 |
| `timeoutExtensions` | `2` | 超时后允许子智能体自己决定续跑几次，每次再加同样的时长 |

## 数据与隐私

默认目录：

```text
$DSH_HOME/delta-chat/
├── state.json       # 账号地址、会话摘要、统计（600）
├── audit.jsonl      # 收发/搜索/错误审计（600）
├── rpc/             # Delta Chat 账号数据库（内核管理）
└── users/           # 每个聊天对象一个工作区文件夹（700）
    └── <邮箱>/
        ├── inbox/   # 对方发来的文件（files/ 与 media/）
        └── outbox/  # TA 想发出去的东西，也可以自己建子目录
```

- 不保存邮箱密码；密码在 Delta Chat 自己的数据库里。
- 审计日志只记消息摘要（每条最多 300 字），用于排查。
- 搜索/抓网页由子智能体调用 DSH 的 `web_search` / `web_fetch` 工具完成，插件不直接发搜索请求。

翻译、会话命名、话题判断这类内部工具会话只跑判断，不挂进任何工作区：它们落在「未分组会话」里，用完即归档，不会在用户的工作区里堆出一串空会话。

## 已知边界

- chatmail 账号是“首次登录自动创建”，但需要当前网络能连上某个 chatmail 中转站；连不上时 `delta_chat_start` 会报错并提示换网络。
- Delta Chat 的端到端加密要求先通过邀请链接/securejoin 握手；直接给陌生地址发消息会报 `e2e encryption unavailable`，这是协议限制，不是插件 bug。
- 插件源码不带任何二进制：`deltachat-rpc-server` 由 `@deltachat/stdio-rpc-server-<平台>-<架构>` 可选依赖按机器安装（linux/darwin/win32/android）。解析顺序是 `binary` 配置 → `DELTA_CHAT_RPC_SERVER` → 本地 `bin/` → 平台 npm 包 → PATH。缺失时报错会直接给出该装的包名。
- 收到消息后会调 `markseen_msgs` 回报已读（对面能看到已读回执）。
- 群聊只在被点名/被接话时回复。
- 主人模式给的是完整 shell/文件权限（`danger-full-access`），命令不经过审核直接执行；请只绑定自己的账号，不要把邀请链接和绑定码外传。
- 非主人会话有自己的工作区 `$DSH_HOME/delta-chat/users/<邮箱>/`：工具面只留 `web_search` / `web_fetch` / `delta_chat_schedule` / `delta_chat_say` 和 `bash` / `read` / `read_image` / `write` / `edit` / `glob` / `grep`，其中所有路径都必须落在工作区内，`tools.guard` 会逐条校验并拒绝越界（`..`、软链接、`/etc`、`~`、`$HOME`）。
- shell 不是白名单制：**能跑什么由大肥鱼自己判断**，插件只硬拦几类会让围栏失效的东西——解释器/脚本运行时（`sh`/`python`/`node`/`sed`/`awk`/`powershell`/`cmd` 这些能绕开路径检查的）、网络客户端（`curl`/`wget`/`ssh`/`pip`/`npm`/`openssl`/`socat` 等，联网走 `web_search`/`web_fetch`）、多合一工具箱（`busybox`/`toybox`）、设备与身份查询（`ip`/`ifconfig`/`getprop`/`hostname`/`uname`/`id`/`whoami`/`df`/`wmic`/`system_profiler` 等）、进程与挂载（`ps`/`kill`/`mount`/`su`）、裸打印环境变量（`env`/`printenv`/`set`），以及直接执行文件（`./x`、`/bin/x`、`C:\\x.exe`）。`git` 只允许工作区内的本地操作，联网子命令和 `--global` 会被拦。其余命令（`date`、`sort`、`find`、`tar`、`zip`、`jq`、`du`…）随便用。
- 通配符由插件自己展开：命令里的未加引号 glob（`*.txt`、`inbox/*`）会用 `fs.globSync` 在工作区里展开，每一条匹配都要落在工作区内，否则整条命令拒绝；展开不到任何文件也拒绝（没法确认指向哪里）。`$变量`、`${...}`、`$'...'`、`~用户`、`%VAR%` 因为不能在不执行任何东西的前提下确定结果，直接拒绝；`$(...)` 和反引号会被拆成独立命令逐条校验。
- 路径校验跨平台：`..`（`/` 或 `\` 分隔）、`~`、`$HOME`、`%USERPROFILE%`、POSIX 绝对路径、Windows 盘符（`C:\x`、`C:/x`）和 UNC（`\\host\share`）都会被判定，工作区外一律拒绝。
- 这是**软隔离**：朋友会话固定使用 `danger-full-access` 加插件的确定性 guard（不依赖 OS 沙箱后端，因此在 Termux/Android、Linux、macOS、Windows 上行为一致）。guard 是确定性的字符串/路径校验，能挡住正常使用和提示词诱导，但挡不住刻意构造的 shell 绕过；不要把不可信的人加进来。
- 朋友也会被提示词明确要求不要查 IP / MAC / 主机名 / 设备型号 / 序列号 / 账号等设备与网络身份信息；`/proc`、`/sys` 这类路径本来就在工作区外面，加上上面那几类命令的硬拦，日常使用里基本摸不到。
- 身份同步（`/sync`）后，两个地址的一对一聊天记录会**交叉合并成一份**：模型看到的是按时间排好的合并记录，长期记忆的压缩也是拿合并后的记录做的，不是各记各的。合并后已经压进记忆的原文会从两边的历史里清掉，避免同一条事在合并窗口里出现两次。
- 收发文件：对方发来的附件自动存到工作区的 `inbox/`；回复里写一行「`[附件] 相对路径 | 说明`」就能发（最多 3 个，单个 ≤ 50MB）；发文件夹会依次尝试 `zip` → `7z` → `tar.gz` 打包再发（跨平台）。主人和朋友用的是同一套标记。
- 聊天/主人模式都依赖 DSH 的 `agents` 服务和模型；如果 profile 没有可用模型，会报错或退回兜底短句。
- 主人会话的工作区固定为 `$DSH_HOME/delta-chat/users/<主人邮箱>/`，和你在哪个工作区启动无关，同一台机器上文件始终在一起管理；agent 预设、模型参数（provider / model / 思考强度）仍然继承 `delta_chat_start` 所在的会话，换模型时重新调用一次即可。
- 插件创建的会话会自动注册成 Workspace 并挂到对应目录下，所以在界面里按工作区分组显示、预设与系统提示词都可查看，不会掉进“未分组”。
- 每个会话的子智能体在服务停止时销毁；重新启动后会按需新建。长期记忆存在 `state.json`（`longMemory` / `memoryUpto`），不依赖子智能体会话。
- “像真人”是角色扮演，不冒充真实存在的人；不承诺转账、见面、恋爱等现实关系。

## 开发

```bash
node --check index.js
node --check lib/rpc.js
node --check lib/store.js
node --check lib/persona.js
node --check lib/prompts.js
node --check lib/tool-policy.js
node --check lib/agent-bridge.js
node --check lib/owner.js
node --check lib/service.js
node --check lib/rpc-binary.js
node --check lib/memory.js
node --check lib/workspace.js
node --check lib/friend-sandbox.js
node test/smoke.mjs   # 提示词拼接 / 回复解析 / 工作区与工具闸门
node test/steer.mjs   # 忙时插话
```

安装为 DSH bundle：

```text
plugin_manager action=install_bundle target=/data/data/com.termux/files/home/dsh_ext
```

## 配置与设置页

配置分三层叠加，后一层覆盖前一层：

1. 包内 `config.json`：随插件发布的默认值（`lib/defaults.js` 是代码里的兜底，两者保持一致）。
2. profile patch 里的 `config`（一般不用动）。
3. `~/.dsh/delta-chat/config.json`：只写你要改的键，没写的键自动跳过、继续沿用默认值。

Web GUI 的「设置」里新增了一栏 **Delta Chat**：可以改昵称、主人邮箱、主动判断开关、重启自动恢复、回复间隔、记忆上限、重试次数等常用项，也能直接编辑 `persona.md` 并保存到 `~/.dsh/delta-chat/prompts/persona.md`。保存设置会自动重启服务让数值生效；保存提示词下一条消息生效。

数据目录（默认 `~/.dsh/delta-chat/`）：

| 文件 | 内容 |
| --- | --- |
| `config.json` | 用户覆盖配置（设置页写这里） |
| `prompts/persona.md` | 可热改的风格提示词 |
| `state.json` | 账号、联系人、记忆、心情、定时消息 |
| `audit.jsonl` | 事件日志（排查用） |

## 适配器契约

`packages/core` 只说三件事：**收消息、发消息、谁是主人**。其余全在适配器：

| 适配器提供 | 内核负责 |
|---|---|
| `start/stop/send/typing/markRead` | 排队、去重、记忆、心情、子智能体 |
| `brief()` 传输说明 | 拼进系统提示词的 `[Transport]` |
| `tools()` 工具 | 挂载 + owner 闸门（`access` 控制好友可见） |
| `commands()` 斜杠命令 | 识别 `/name arg` + owner 闸门 + `/help` |
| `chatList/contacts/chatMembers/sendReaction` | 通过工具暴露给模型 |
| 地址/指纹 | `person.identities[]`、`/pair 六位码` |

完整规则见 `docs/ADAPTER-CONTRACT.md`，进度见 `TASKS-ouk.md`。
