# Ouk 拆分任务清单（给 DSH 智能体执行）

> 分支：`api`。每个任务都是独立可验收的；带 ✅ 的是已完成。
> 约定：一项任务一个 commit，提交信息 `ouk: <任务号> <做了什么>`。

## 阶段 0：地基（估 1 天）

- [x] **T0.1** 建分支 `api`
- [x] **T0.2** 写 `docs/ARCHITECTURE.md`（职责边界、数据归属、流程）
- [x] **T0.3** 写 `docs/PLUGIN_API.md`（适配器接口、capabilities、收发约定、最小示例）
- [x] **T0.4** 回答 ARCHITECTURE §8 的 5 个未决问题，定稿接口（改文档，不写码）
- [x] **T0.5** 定包布局：`packages/core` + `packages/delta-chat`，根 `package.json` 用 workspaces

**验收**：`docs/` 三份文档存在且相互一致；`npm ls` 能看到两个包。

## 阶段 1：内核骨架（估 2 天）

- [x] **T1.1** `packages/core`：插件入口 + `OukCore`（attachAdapter/detachAdapter/receiveMessage/resolvePerson/capabilities/registerCommands）+ 6 条单测
- [x] **T1.2** 状态文件 `~/.dsh/ouk/state.json` v2：`conversations['<adapterId>:<chatId>']`、`people`、`seen`
- [x] **T1.3** 数据迁移 `lib/migrate.js`：transformLegacyState + migrateLegacy({dryRun,force})，幂等，原件不动；4 条单测
- [x] **T1.4** person 模型：`people/<personId>/{workspace,memory}`、`resolvePerson`（指纹→绑定→新建）、`linkIdentity`、主人多地址合并
- [x] **T1.5** 审计 `audit.jsonl` 新目录；`status()`/`statusText()` 支持多适配器与主人摘要

**验收**：只装内核时 `delta_chat_status` 等价接口返回「无适配器」；`state.json` 迁移后旧会话可继续。

## 阶段 2：消息管道（估 3 天）

- [x] **T2.1** `receiveMessage`：去重（sender+messageId）、附件落地到发送者 inbox、按会话串行入队、心情淡出/记忆吸收钩子
- [x] **T2.2** 出站统一走 `lib/outbound.js`（`adapter.send`）：say/file、逐条发送、退避重试、失败审计；主动/定时复用同一出口
- [x] **T2.3** typing / 已读：能力为 true 才调，失败静默（收到消息即标已读）
- [x] **T2.4** 回声去重：`send` 返回的 messageId 记入 `sentIds`，回灌时忽略（不靠文本相似度）
- [x] **T2.5** 适配器掉线：出站报“未安装/不可用”，核心不崩；重连归适配器

**验收**：用一个假适配器（内存 echo）跑通「收 → 记忆 → 子智能体 → 发」，不需要 Delta Chat。

## 阶段 3：把 Delta Chat 搬成适配器（估 3 天）

- [x] **T3.1** 搬 `lib/rpc.js`、`lib/rpc-binary.js` 到 `packages/delta/lib/`（中转站逻辑留待 T3.6）
- [x] **T3.2** 实现 `start/stop/send/sendFile/typing/markRead/describeChat/contacts`（账号地址即 `resolveAccount` 的产出）
- [x] **T3.3** 收消息循环 `get_next_msgs`/`get_messages` → `core.receiveMessage`，附件下载进适配器 inbox 再由内核落 workspace
- [ ] **T3.4** Delta 专有命令（relay / delete-friend / move / owner）注册进 `core.registerCommands('delta-chat', …)`
- [ ] **T3.5** Delta 专有工具（rpc / relay / owner / delete-friend）注册进适配器插件，名字 `ouk_delta_*`
- [ ] **T3.6** 配对/主人指纹：改为适配器提供 `contacts()` + 指纹，内核规则不变

**验收**：卸载 Delta 适配器后内核照常运行；装上后行为与现在一致（收发、主动、定时、文件、命令）。

## 阶段 4：工具与提示词改名（估 1 天）

- [x] **T4.1** 工具名 `delta_chat_*` → `ouk_*`（24 个），旧名保留别名（`legacyToolNames:false` 可关）
- [ ] **T4.2** 工具实现改调 `ctx.get('oukCore')`：2.0 侧 `ouk_status`/`ouk_migrate`/`ouk_delta_status` 已走 core；根插件 1.x 载体仍是 service，随 T6 下线
- [x] **T4.3** 提示词（persona.js 全部）、状态文案、smoke 断言同步；README 随 T6

**验收**：`grep -r delta_chat lib/ packages/core` 只剩别名表。

## 阶段 5：设置页 Tab（估 2 天）

- [x] **T5.1** 内核客户端 `packages/core/lib/client.js`：卡片标题 `Ouk core`，顶部 Tab（核心/提示词/记忆/时间/适配器）
- [x] **T5.2** Tab 内容：核心（状态/人/会话）、提示词（persona+style 可存）、记忆（每会话字数/心情）、时间（说明，唤醒归适配器）、适配器
- [x] **T5.3** `ouk.settings.tab` slot：内核用 `slots.entries/ subscribe` 渲染，适配器 try/catch 注册（delta 客户端已注册）
- [x] **T5.4** Delta 适配器 Tab：账号/地址/邀请链接/启停/复制/中转站列表 + 适配器设置（轮询、状态签名、头像、附件上限）；指纹绑定未接
- [x] **T5.5** 服务端路由：`/dsh-ouk/api`（内核：state/prompts/savePersona/saveStyle/migrate）+ `/dsh-ouk-delta/api`（status/restart/stop）

**验收**：设置页能看到 `Ouk core` 和 Tab 切换；去掉适配器时「适配器」Tab 显示空态。

## 阶段 2.6：子智能体（大脑）

- [x] **T2.6** `lib/brain.js`：conversationView/splitReply/createBrain（注入 ask 或 AgentBridge，按 person 分工作区与权限）
- [x] **T2.7** `core.readPrompt/writePrompt` + persona 拼装（style+owner 注释+记忆+心情）；core persona 内工具名已改 ouk_*；5 条单测

## 阶段 5.5：设置项与行为补齐（2026-12-12）

- [x] 内核 `settings.json`：名字/去抖/唤醒节奏/原文条数/记忆上限/子智能体限制/会话轮数/续答/免打扰/重试
- [x] 适配器 `settings.json`：轮询间隔/状态签名/头像/附件上限
- [x] 设置页「人」页：身份列表、合并身份（`linkIdentity`）、设为主人（`setOwner`）
- [x] 记忆随人：`person.memory/memories/longMemory`，state v3 迁移
- [x] 截断续答（`continueRetries`/`continueText`）、免打扰时段（`quietStart/quietEnd`）、适配器失败重试（`retryEveryMinutes/retryMax`）
- [ ] 分层记忆权重（1.x `mem*`）未移植：内核目前只有单一 `longMemory` 摘要；`memory2.js` 有实现但未接
- [ ] 模型选择（1.x `provider/model/utility*`）未做进界面：2.0 用 profile 默认模型

## 阶段 6：质量与发布（估 2 天）

- [x] **T6.1** 单测：person 解析、迁移、回声去重、命令路由、唤醒时钟、设置、记忆随人、续答、免打扰、重试（65 条）
- [x] **T6.2** 假适配器 e2e（`test/adapters/loopback.mjs`）+ 真机 web/`dsh --profile ouk-e2e` 启动验证
- [x] **T6.3** `README.md` 重写：内核 / 适配器 / 安装组合 / 设置项归属 / 用户与记忆
- [x] **T6.4** 版本 2.0.0，两个包各自 `package.json`
- [ ] **T6.5** 回滚预案：`master` 保持 1.x，`api` 合入前打 tag

**验收**：`npm test` 全绿；全新 `DSH_HOME` 上装 core + delta 能完整聊天；旧数据升级不丢。

## 依赖关系

```
T0.4/T0.5 → T1.* → T2.* → T3.* → T4.*/T5.* → T6.*
                        ↘ T2.5（掉线）可并行
```

## 风险

| 风险 | 处理 |
| --- | --- |
| service.js 5200 行，拆错边界 | 先按「是否 import 传输库」划线，再按职责细分 |
| 迁移丢数据 | 复制不移动；失败回滚；`--dry-run` |
| 工具改名打断现有会话 | 别名保留一个版本 |
| 设置页 Tab 与 DSH slot API 不兼容 | T5.3 先做 spike，跑不通就退回「每个适配器独立设置卡」 |
