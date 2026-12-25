# 开发文档

> `ouk-adapter-dev` skill（源文件 `skills/ouk-adapter-dev/SKILL.md`）可在设置页「核心」点「安装 skill」复制到全局 `~/.dsh/skills/ouk-adapter-dev/`（目录不存在会自动创建）；改了这份 SKILL.md 之后也可以手动同步：
>
> ```bash
> cp skills/ouk-adapter-dev/SKILL.md ~/.dsh/skills/ouk-adapter-dev/SKILL.md
> ```（Ouk 2.0）

面向改这个仓库的人：怎么跑、怎么测、怎么加一个适配器/工具/设置项，以及踩过的坑。
架构背景见 `ARCHITECTURE.md`，适配器接口见 `ADAPTER-CONTRACT.md`，待办见 `../TASKS-ouk.md`。

## 1. 环境

- Node ≥ 22（用到 `node --test`、`fs.cpSync`、顶层 await）；
- Termux/Android 也能跑，但没有可用沙箱：`workspace-write` 实际不可用，见 §7；
- Delta 适配器依赖 `@deltachat/stdio-rpc-server-*` 里的原生二进制（`packages/delta/lib/rpc-binary.js` 负责找）。

## 2. 仓库结构

```
/                 dsh-ouk-core          内核插件（服务名 oukCore）
  index.js        装配：core + engine + brain + 工具 + 设置 API + 生命周期
  lib/            内核实现
  test/           内核测试
  skills/         随包 skill（ouk-adapter-dev）
packages/delta/   dsh-ouk-delta-chat    Delta Chat 适配器（随内核一起分发）
packages/dsh-im/  dsh-ouk-dsh-im        DSH IM 桥接适配器（随内核一起分发，需 DSH IM bundle）
docs/             架构、契约、开发文档
scripts/          真实传输冒烟：e2e-real.mjs / e2e-receive.mjs
```

## 3. 装到 DSH 里

```bash
pnpm dsh plugin add /path/to/dsh_ext
# 或者手动 link 仓库根目录（它自带 packages/delta、packages/dsh-im 适配器）
"dependencies": { "dsh-ouk-core": "link:/path/to/dsh_ext" }
```

启动后：

- 设置页出现「Ouk core」以及「Delta Chat 适配器」「DSH IM 适配器」卡片；
- 数据落在 `~/.dsh/ouk/`（`DSH_HOME` 可改根）；
- 服务名 `oukCore`，适配器用 `ctx.get('oukCore').attachAdapter(adapter)` 注册。

**改完客户端（`lib/client.js`）要重启 DSH 进程再刷新页面**，热更新不覆盖设置页。

安装后的 profile 里只需要 `dsh-ouk-core` 一个包：`cordis.patch.yml` 用子路径 `dsh-ouk-core/packages/delta` 和 `dsh-ouk-core/packages/dsh-im` 把两个自带适配器作为独立插件条目加载（插件页能看到它们），设置页里的适配器卡片由内核的客户端 bundle 注册；这两个 packages 随包分发，不作为单独的 npm 依赖。

## 4. 测试

```bash
npm test                                  # test + packages/delta/test + packages/dsh-im/test
node --test test/api.test.mjs             # 单文件
node scripts/e2e-real.mjs                 # 真账号启动：起适配器、读地址/邀请、停
node scripts/e2e-receive.mjs              # 两个临时账号 secure join 后收发一轮
```

e2e 会新建临时 `DSH_HOME` 与临时 chatmail 账号，不发消息给真人；需要网络。

测试与 e2e 的临时目录统一放在 **`~/temp`**（`test/tmp.mjs` 的 `tempDir()`），
不往 `$HOME` 根下写东西；`OUK_TMP=/some/dir` 可以改位置，每次运行会顺手删掉一天前的旧 `ouk-*/dc-*/dsh-dc-*` 目录。

测试用 `node:test` + `assert/strict`，不引第三方断言库。每个新行为至少一条用例；
涉及真实 RPC 的保持“可注入”：适配器方法都走 `this.rpc.call`，测试里传假 `rpc`。

## 5. 加一个适配器

最小实现（详见 `ADAPTER-CONTRACT.md`）：

```js
export class MyAdapter {
  constructor({ core, logger, config = {}, dataDir }) {
    this.id = 'my-chat'
    this.displayName = 'My Chat'
    this.capabilities = { files: true, typing: false, readReceipts: false, groups: false, contacts: true }
    this.core = core
    this.dataDir = dataDir
  }
  async start() { /* 登录；失败 throw */ }
  async stop() {}
  async send({ chatId }, { text }) { return { messageId: '…' } }
  brief() { return '- 这是 My Chat…' }
  tools() { return [] }      // 可选：本传输专有工具
  commands() { return [] }   // 可选：本传输专有命令
  commandPrefixes() { return { kernel: '/', adapter: '//' } } // 可选：前缀由适配器决定
}
```

收到消息就调：

```js
core.receiveMessage({
  adapterId: this.id,
  chat: { id: String(chatId), name, isGroup: false, address, members: [] },
  sender: { id, address, name, fingerprint },
  message: { id, text, at, attachments: [], quote: null, mentions: [], addressed: true },
})
```

群聊时 `chat.isGroup: true`，`chat.members` 尽量给出 `{id, name, address}`，`message.addressed` 必须反映机器人是否被直接点名；未点名的群消息也要交给内核（`addressed: false`），内核会把它当上下文和记忆，而不是丢弃。

不要在内核里 import 这个包的代码；两边只通过对象接口说话。

## 6. 加工具 / 命令 / 设置项

**内核工具**：`lib/tools.js` 里加 `{ name: 'ouk_x', description, parameters, execute }`，
默认 owner-only；要给好友用加 `access: 'friend' | 'both'`。

**适配器工具**：`packages/delta/lib/tools.js`，由 `adapter.tools()` 返回，内核 `mountAdapterTools` 挂载，
detach 自动卸载。工具里拿当前会话用 `resolveRef(adapter, args, exec)`。

**命令**：适配器实现 `commandPrefixes()` 返回 `{ kernel, adapter }`（字符串或数组），前缀由适配器自己决定；`packages/delta/lib/commands.js` 返回 `{ name, aliases, description, ownerOnly, run({core, conversation, person, arg, prefix}) }`。内核 `commands.js` 按当前适配器声明的前缀解析 kernel/adapter 命令、处理 owner 闸门与 help；没有声明前缀的适配器不触发命令。

**设置项**：`lib/settings.js` 的 `CORE_SETTINGS` 加一行。
`kind` 只认 **`text` / `number` / `bool`**——写成 `boolean` 不会被 coerce，读出来是字符串，布尔判断永远不成立（踩过）。

## 7. 客户端（设置页）

入口：`lib/client.js` 的 `apply(ctx)`，注册 `settings.section`；子槽 `ouk.settings.tab` 给适配器。

约定：

- 下拉用宿主 `Menu`（`UI.Menu`），`anchor` 就是触发按钮，**不要自己再渲染一份**；
- `Dropdown` 这类组件定义在 `Section` **外面**，否则父组件每次重渲染都会卸载重建、菜单会自己关；
- 切 Tab 的离场快照背景色要量页面真实背景（`pageBackground()`），不要写死 `bg-layer-*`，深色模式会闪；
- 滚动容器设 `scrollbar-gutter: stable`（宿主容器），别给 `html`/`body` 加常驻滚动条；
- 不要按“变量名切片”批量替换代码块——上次这么干把 `peopleTab/time/adaptersTab` 一起删了，三个 Tab 全白。

客户端目前没有渲染测试（node 里没有宿主），改完必须人工在浏览器里过一遍七个 Tab。

## 8. 调试

```bash
# 最近的审计事件（people/message/turn/command/pair 都在里面）
tail -f ~/.dsh/ouk/audit.jsonl | jq -c '{at,event}'

# 看接口返回
curl -s http://127.0.0.1:3105/dsh-ouk/api | jq '.people'

# 状态文件（人、会话、原文、配对码）
jq '.people | keys' ~/.dsh/ouk/state.json
```

常见问题：

| 现象 | 先看 |
| --- | --- |
| 页面空、列表没人 | 请求 `/dsh-ouk/api` 的返回与时间；客户端启动时会重试，仍空就是后端报错 |
| 会话“仅可查看” | 是否已 `/pair` 绑主人；`state.json` 里 `people[*].isOwner` |
| 收不到消息 | `audit.jsonl` 里 `adapter.delta.message_in`；`get_next_msgs` 是否报错 |
| 记忆为空 | `memoryAuto` 默认关，先看 `ouk_note` 有没有写；`people[*].memories` |

## 9. Delta RPC 的坑

这版 `deltachat-rpc-server` 的方法与很多教程不一样：

- `get_contacts` 要 3 个参数：`[accountId, 0, '']`；
- 没有 `get_chatlist`，用 `get_chatlist_entries [id, 0, null, null]` + `get_chatlist_items_by_entries`；
- `get_contact` 不返回指纹，指纹在 `get_contact_encryption_info` 的文本里（正则抓第一段 40 位十六进制）；
- `secure_join` 是加入邀请链接的方法（不是 `join_securejoin`），加入后要等 `get_full_chat_by_id().canSend` 才可发；
- 发送到未完成握手的会话会报 `key is missing`。

## 10. 分支与发布

- 发布前跑全量测试；仓库根目录是内核，`packages/delta` 是自带适配器；
- 提交信息用「ouk: 做了什么」；一次提交一件事；
- 发布：改根 `package.json` 与 `packages/delta/package.json` 版本 → `npm test` + e2e → 合并到 `master` 并推送；
