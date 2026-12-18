# Ouk 自我进化闭环（Hermes + dsh-memory 综合版，省 token 方案）

> 分支：`feat/self-evolution`（从 master 切出，目前只写这份计划，不改代码）
> 参考：NousResearch Hermes Agent 的 learning loop；penglai-doll/dsh-memory（Hermes 风格持久记忆 + 后台 review）；csyangwen/dsh-memory-evolve（记忆/技能进化生态）。
> 目标：用最小的后台 token，做出“越用越了解你、经验可复用”的效果。

## 1. 两条参考路线与本方案的取舍

| 设计点 | Hermes Agent | dsh-memory（penglai-doll） | Ouk 本方案决策 |
|---|---|---|---|
| 记忆形态 | MEMORY.md / USER.md，`§` 条目，字符预算 2200/1375，任务中可写 | 同 Hermes，纯函数 store、预算/威胁扫描、原子 batch | 采用“USER 画像 + MEMORY 事实/教训”两个逻辑轨，条目化 + 字符预算；存储仍用 Ouk 的 `person.memories`/state（设置页可编辑），不搬文件作为唯一真相 |
| 注入与缓存 | 会话开始冻结快照注入 system prompt，符合 prefix-cache 不变式 | 同 Hermes（会话内写入立即落盘，下个会话才进 prompt） | **采纳 prefix-cache 原则**：动态记忆/教训不进频繁变化的 system prompt；Ouk 继续放在每轮 user prompt 的动态块里，按“回合开始时的快照”生成（回合内写入下回合生效）。若将来放 system 段，必须按会话开始冻结 |
| 写入协议 | memory 工具 add/replace/remove 或原子 operations；预算只校验最终结果；replace/remove 用短唯一子串；超预算返回当前条目整合 | 同 Hermes；成功响应终止、防重复调用；host fs version guard + 原子 rename | **采纳**：统一 `applyMemoryOps`，聊天写入与后台反思共用；最终结果预算校验；短唯一子串匹配，歧义拒绝；并发用版本戳/串行锁；超预算不部分写入 |
| 安全扫描 | threat patterns 扫描注入文本；命中占位/拒绝 | 写入时拒绝不可见/双向控制字符和覆盖指令短语；注入前二次扫描，命中 `[BLOCKED: …]` 占位，磁盘保留原文 | **采纳**：新增 `scanThreats`，写入拒绝 + 注入二次扫描；记忆/教训/技能内容全部过扫描；Block 原文不注入，保留给用户检查；审计记录 |
| 后台 review | 每轮后 fork 一个工具白名单只有 memory 的 review agent | `agent/turn-stopping` 后后台重放会话转录（尾部截断到 40000 字符），调用 llm 跑仅 memory 工具的迷你循环；maxIterations 3；子代理跳过、插件停止中止 | **部分采纳**：保留“后台、工具白名单/无工具、失败静默、可中止、跳过内部会话”；但**不**重放 40k 字符全文、不默认每轮跑完整工具循环。Ouk 用增量摘要 + 单次纯 JSON utility 调用（见 §3），更省 token；后续有数据再考虑小工具循环 |
| Nudge | memory.nudge_interval 每 N 轮提醒使用记忆 | `nudgeInterval` + `{{memory_usage_state}}` prompt 变量 | **采纳**：每 N 轮没用记忆工具时在 prompt 里追加一行零 token 级提醒；另有低频后台整理（§3.3） |
| 模型路由 | 主会话模型（cache warm） | review 未配置时：会话自身 request context → 默认模型选择 | **不采纳主模型优先**：后台默认走 utility 模型（`core.resolveUtilitySelection()` + `utilityCallConfig`，见刚修好的回退/effort 兼容）；utility 不可用才回退默认/聊天模型。避免后台 review 用最贵模型 |
| 技能进化 | skill distillation、/learn、curator | v0.1 未移植，DSH 侧留给 skills-manager；生态 dsh-memory-evolve 有技能自我进化 | **阶段 C 默认关闭**：只生成草稿，遵循“AI 只提议，主人确认”；好友会话不提升全局技能 |
| 作用域 | 单用户：USER.md + MEMORY.md | 全局（`$DSH_HOME/memories/`），无多用户聊天概念 | Ouk 是多用户聊天：记忆按 `person` 隔离（跨适配器同一人共享）；全局 `evolve.md`/技能只允许主人会话或主人手动写入 |

**结论：** dsh-memory 的**存储约束、原子写入、安全扫描、冻结快照/nudge**确实比初版计划更成熟，应吸收；但它的“每轮重放完整转录 + 迷你工具循环 + 主会话模型”成本高，不适合 Ouk 的省 token 目标。两者结合：**Hermes/dsh-memory 的记忆纪律 + Ouk 的增量 utility 调用架构**。

## 2. 现有基础与需要先对齐的漂移

Ouk 2.0 已有：

- 按 `person` 存的 `memory` / `longMemory` / `memories`，设置页可编辑记忆条目（`text` / `level` / `weight` / `triggers`），`ouk_note` 可写 mood/memory；
- `ouk_recall`（当前会话原文检索）、`ouk_session_search`（历史会话原文搜索）；
- `lib/evolve.js` 的 `EvolveBook`（`~/.dsh/ouk/evolve.md`，带快照历史）、`mergeRules`、`similar` 去重；
- `lib/memory2.js` 的 `LayeredMemory`（权重/升降级/关联）和 persona 托管块辅助函数；
- `persona.js` 的 `evolveBlock` / `evolveReflectPrompt`；
- `ouk_schedule` / 唤醒定时器、后台 utility/judge 模型调用链路；
- 设置页 API、SSE、审计日志和记忆编辑器。

**已知漂移（实施第一步处理）：**

- `ouk_evolve` 实际只支持 `show` / `note` / `forget`，persona 提示词还写了 `reflect`、`persona`、`persona-forget`；
- `evolve.md` 未注入提示词，`evolveReflectPrompt` / `EvolveBook` / `LayeredMemory` 大部分未接线；
- `memoryAuto` 默认关闭，只压缩历史，不是学习闭环；
- 记忆条目缺少统一预算/原子操作/威胁扫描，写新条目不会按触发词注入 prompt。

**非目标（v1 不做）：**

- 不引入向量数据库/embedding；
- 不让后台反思调用 DSH Agent 工具、不执行命令、不新建 DSH session；
- 不让好友会话写全局面人、全局技能或全局 `evolve.md`；
- 不重放完整转录（不采用 dsh-memory 的 40k transcript 默认方案）；
- 不做每轮必跑的后台调用；不做自动模型权重训练。

## 3. 核心设计原则

1. **后台只用 utility 小模型，直接走 `ctx.get('llm').stream`**，不经过 AgentBridge；沿用 `lib/model-call.js` 的 `utilityCallConfig` 和 `core.resolveUtilitySelection()`，不强制模型不支持的 `reasoningEffort`。
2. **增量 + 快照**：记录每个会话/人的反思游标，只给新增内容；每回合开始时取一份记忆快照，回合内写入不改变本回合 prompt，下回合才生效；**system prompt 保持稳定**，动态记忆放 user prompt 的 `[What you know about them]` 区块，以保 prompt cache。
3. **严格预算**：每次调用限制 `maxTokens`、输入字符数、触发间隔、每日调用上限；所有后台调用设 `purpose: 'ouk-evolve-*'`，审计记 chars/耗时。
4. **AI 提议、代码校验**：模型只输出 JSON 提案，不能直接写文件/执行命令；本地统一做 schema 校验、威胁扫描、去重、预算检查、按条目合并/替换。
5. **多用户隔离**：好友只写自己的 USER/MEMORY/托管块；全局 `evolve.md`、技能提升只能来自主人或主人确认。
6. **可关闭、可观测、可回滚**：设置页开关/用量/上次结果；`evolve.md` 保留快照；记忆替换前保留旧值/审计；读取失败保留旧快照，不写坏数据。

## 4. 记忆模型（采用 dsh-memory 的纪律，落在 Ouk 存储）

每个 `person` 两个逻辑轨（都落在现有 `person.memories` 条目集合里，用可选 `kind` 区分；设置页记忆编辑器仍可编辑）：

- **USER（画像）**：`kind: 'profile'`，偏好/沟通风格/长期习惯，字符预算 **1375**；每轮固定注入但有上限（注入 ≤600 字）。
- **MEMORY（事实/经验）**：`kind: 'fact' | 'preference' | 'lesson'` 等，环境、约定、工具坑、可复用教训，字符预算 **2200**；按当前消息触发词/关键词重叠注入 top 3（注入 ≤400 字）。
- **全局养成**：`~/.dsh/ouk/evolve.md`（仅主人可写），保持 ≤1200 字，注入 ≤600 字（作为行为教训，不放 system 的易变段；放每轮 user prompt 的固定小段或 system 稳定快照）。
- 旧 `person.memory` / `person.longMemory` 保留兼容，不迁移；新逻辑读取时优先结构化条目，旧字段照旧可用。

**原子操作协议（`lib/memory-ops.js`，聊天工具与反思共用）：**

- 操作：`add` / `replace` / `remove`，或 `operations` 数组批量原子执行；`replace`/`remove` 用短唯一子串匹配条目，匹配 0 条或多条都拒绝；成功后返回终止性结果。
- **预算只对最终结果校验**：允许一次 batch 先删后增腾空间；超预算返回当前条目摘要供模型整合重试，不写入部分结果。
- 威胁扫描：写入前 `scanThreats` 拒绝不可见/双向控制字符、已知指令覆盖短语；注入前二次扫描，命中条目渲染为 `[BLOCKED: …]`，磁盘原文保留但绝不进 prompt；拒绝/拦截记 audit。
- 并发：`applyMemoryOps` 带版本戳/串行锁，反思与用户手动编辑冲突时重新读取或放弃本次写，不覆盖新改动；写盘沿用 core 的 `save()` 原子持久化（并保留旧值以便回滚）。
- 现有 `ouk_note kind="memory"` 继续可用，但内部改走同一套 add/replace 操作与预算/扫描；`ouk_evolve` 保留 `show/note/forget`，补 `reflect`；未实现的 `persona` 动作先从提示词移除或后续实现。

**注入策略：**

- 每回合在 `brain.js` 生成 conversationView 时取一份快照：
  - 固定：USER 画像（≤600 字）+ 全局/个人 lessons（≤600 字）；
  - 动态：按当前消息与 `triggers`/文本关键词、bigram 重叠选 top3 普通记忆（≤400 字）；
  - 总计动态注入约 ≤1600 字；不塞全部记忆；
- 写入在回合内只持久化，快照下回合刷新，避免同一回合内 prompt 抖动和缓存失效；
- 不把动态记忆写进 `composeSystemPrompt` 生成的 system 文本；保留当前 `memoryBlock` 的位置（user prompt 内）。

## 5. 四个学习环节

### 5.1 Stage A：回合末微反思（主力）

- 触发（全部满足）：`selfEvolve !== false`；有实际对话/工具结果（纯命令、纯 `[不回]` 无操作跳过）；自上次该人反思后新增消息 ≥ `evolveMinEntries`（默认 4）或 ≥1 次工具调用；距上次该人反思 ≥ `evolveCooldownMs`（默认 10 分钟）；同一人仅一个 in-flight；每日全局调用数 < `evolveDailyCalls`（默认 100）。
- 输入（≤约 1.5k tokens）：最近未反思对话增量最多 6 条，每条截断 200 字；工具只给 ≤300 字“做了什么/结果如何”；该人 USER/MEMORY 摘要 ≤800 字；当前 lessons ≤600 字；指令短。
- 参数：`temperature: 0`，`maxTokens: 400`，`purpose: 'ouk-evolve-reflect'`，无工具、单次调用。
- 输出严格 JSON：
  ```json
  {"skip": false,
   "operations": [
     {"action": "add", "track": "memory|user", "text": "...", "triggers": ["..."], "kind": "fact|preference|profile|lesson"}
   ],
   "lessons": {"add": ["..."], "remove": ["..."]}}
  ```
  最大 3 条操作、text ≤160 字、triggers ≤4、lessons 各 ≤2；无内容返回 `skip:true`。
- 应用：`applyMemoryOps` 原子校验预算/威胁/版本；好友的 lessons 只写该人托管块或跳过（不写全局 `evolve.md`）；主人 lessons 可写 `evolve.md`。解析失败/超时/为空只 audit 不重试；失败不推进游标但进入冷却。

### 5.2 用户画像

- 通过 `track:'user'`（`kind:'profile'`）由 Stage A 增补；Stage B 合并重复、淘汰过时画像；最多 8 条、1375 字预算；固定注入上限 600 字。
- 只记录稳定偏好/沟通习惯，不记临时事实；好友与主人各自独立。

### 5.3 Stage B：低频 Nudge/整理

- **Prompt nudge**：若连续 `memoryNudgeInterval`（默认 8）轮没有读写记忆工具，在下一轮 user prompt 里加一行短提醒（不额外调用模型）。
- **后台整理**：内部定时器（沿用 `setInterval` 轮询 `core.loaded`，不用 `core.start().then`），每个活跃人每天最多 1 次且有新记忆才跑；不启动 Agent 回合、不带工具。
  - 输入：USER/MEMORY 摘要 + 最近 3 条反思摘要（≤2.5k tokens）；输出 JSON：合并/改写重复条目、删除过时项、lessons 调整；`maxTokens: 400`；无变化返回 `changed:false` 不写盘。
  - 预算共享每日 `evolveDailyCalls`；每日整理最多 1 次/人；可关闭 `evolveNudge`。
- 参考 dsh-memory 的 threat/budget/版本守卫同样适用。

### 5.4 按需检索与跨会话

- 每轮本地关键词/bigram 匹配 USER/MEMORY 触发词取 top3（零模型调用）；
- 保留 `ouk_recall` / `ouk_session_search` 做深度原文检索；
- v1 不自动给所有历史做 LLM 摘要；若后续需要，做“会话滚动摘要缓存”（按 sourceStamp 失效、只生成一次），不纳入首版。

## 6. Stage C：技能进化（默认关闭）

- `evolveSkills` 默认 `false`；只有主人开启且复杂任务时才跑。
- 触发：成功回合且工具调用 ≥3 次（或明显多步流程）；同一人 6 小时 ≤1 次，全局每日 ≤10 次；`maxTokens: 600`，输入只有步骤/结果摘要（不给完整工具输出）。
- 输出 JSON：`{"name","description","triggers","steps"}`，低置信/失败丢弃；先落到 `~/.dsh/ouk/skills/drafts/<slug>.md`，**不自动全局生效**；好友产物只存该好友草稿，不提升。
- 主人确认或成功复用 2 次后才提升到 `~/.dsh/skills/<slug>/SKILL.md`（参考 DSH skills 管理约定，写后触发技能目录刷新/`skills/change`）；记录 uses/successes/lastUsed/sourcePersonId；淘汰/修订走 Stage B 提案；全程 audit。
- 遵循“AI 只提议，主人确认”，不自动覆盖已有技能。

## 7. 数据模型与文件改动

### 新增/修改文件

- **新增 `lib/memory-ops.js`**：`scanThreats(text)`、`applyMemoryOps(personOrCore, ops, opts)`（最终预算校验、唯一子串 replace/remove、串行锁/版本戳、审计）、预算常量（USER 1375 / MEMORY 2200 / 全局 1200）；供工具、反思、API 共用。
- **新增 `lib/self-evolve.js`**：`createSelfEvolver({ ctx, core, logger })`，`afterTurn({ conversation, person, turnInfo })`（异步不阻塞）、`reflectNow({ personId, conversation, force })`、`consolidate({ personId, force })`、`status()`；增量游标 `state.evolve = { byPerson: { [id]: { seq, lastAt } }, counters }`；JSON 解析/预算/去重/冷却/每日上限/审计事件。
- `lib/model-call.js`：复用 `utilityCallConfig`；提取公共 `parseJsonObject`（judge 已有 `firstJsonObject` 可移入）。
- `lib/evolve.js` / `lib/memory2.js`：复用 `EvolveBook.mergeRules`/`similar`；清理未接线代码或接入；`ouk_evolve` 补 `reflect`；persona 提示漂移修正（未实现的 `persona` 动作删掉或实现）。
- `lib/core.js`：memory 操作 helper、`evolve` 默认状态、预算计数、audit、旧字段兼容。
- `lib/settings.js`：新增 `selfEvolve`（默认 true，仅轻量反思）、`evolveSkills`（默认 false）、`evolveNudge`（默认 true）、`evolveDailyCalls`（100）、`evolveCooldownMs`（600000）、`evolveMinEntries`（4）、`memoryNudgeInterval`（8）、`userCharLimit`（1375）、`memoryCharLimit`（2200）；设置页说明“后台小模型调用，可随时关闭”。
- `lib/engine.js`：回合成功/无声结束处非阻塞调用 `selfEvolver.afterTurn(...)`；命令回合不触发；`memoryAuto` 语义保持不变。
- `lib/brain.js` + `lib/persona.js`：新增动态记忆块（USER 画像 + 触发 top3 + lessons），限制字数；**不改 system prompt 的稳定部分组成**；旧 `[What you know about them]` 字段保持向后兼容。
- `index.js`：创建并传入 selfEvolver；启动空闲整理定时器（`setInterval` 轮询 `core.loaded`）；关闭/卸载时停止并中止 in-flight review。
- `lib/api.js`：`readEvolve` 状态（上次运行、计数、lessons/drafts 统计）、`runEvolve` 手动触发整理/反思；`state.evolve` 简况；audit `evolve.reflect_start/done/skip/failed`、`evolve.consolidate_*`、`evolve.skill_draft/promote`、`memory.blocked`。
- `lib/client.js`：记忆 Tab 或核心 Tab 增加“自我进化”卡片：总开关、技能开关（默认关）、每日用量/上次反思时间、`立即整理` 按钮、只读 lessons/草稿列表。
- 测试：新增 `test/memory-ops.test.mjs`（预算/批量/唯一子串/威胁扫描/并发版本）、`test/self-evolve.test.mjs`（触发/冷却/每日限额/JSON 解析/隔离/快照注入）；补 `test/api.test.mjs`、`test/client.test.mjs`；现有 163 条保持全绿。

### 兼容与安全

- `person.memories` 兼容数组与 `{version, items}`；新可选字段 `kind/source/updatedAt` 旧代码忽略；
- 记忆/教训/技能文本来自聊天，均按不可信输入处理：截断、去控制字符/覆盖短语、不拼进路径/命令；扫描命中不注入；
- 读取记忆失败保留旧快照，不把坏数据注入；写入走原子替换/版本守卫；
- 审计只存摘要/字数，不把完整敏感正文写进日志；
- 好友不能影响其他人/全局规则；所有全局写入只来自主人会话或主人确认。

## 8. Token 预算与验收标准

| 调用 | 触发 | 输入上限 | 输出上限 | 频率上限 |
|---|---|---|---|---|
| Stage A 回合末反思 | 新增≥4条或≥1次工具调用 | 增量≤6条×200字 + 摘要≤1400字 | 400 tokens | 每人冷却10分钟，每日全局100次 |
| Stage B 每日整理 | 有新记忆且空闲 | ≤2.5k tokens | 400 tokens | 每人每天1次（共享每日预算） |
| Stage C 技能候选 | 工具≥3次且主人开启 | ≤2.5k tokens | 600 tokens | 每人6小时1次，每日全局10次 |

- 预计正常使用额外 token 为主对话的 **5%–20%**；高活跃也被每日上限封顶。实现后先统计 `chars` 与可选 usage，再决定是否放宽阈值。
- 验收：
  1. 普通回合结束不阻塞回复；没有足够新内容不产生后台请求；`selfEvolve` 关闭后零后台调用；
  2. 新信息写入带触发词条目，重复信息去重；replace/remove 唯一匹配；超预算不部分写入且返回当前条目供整合；
  3. 威胁文本写入被拒/注入显示 `[BLOCKED]`；读取失败保留旧快照；
  4. 每轮只注入 USER 画像 + 触发 top3 + lessons（有字符上限）；system prompt 不因记忆变化而抖动；回合内写入下回合生效；
  5. 好友不写全局 `evolve.md`/全局技能；所有学习写入有 audit、`evolve.md` 可回滚；
  6. 全量测试 `node --test test packages/delta/test` 通过；手动验证设置页开关/计数/触发、重启保留游标。

## 9. 实施顺序（明天下午开始）

1. **P0 对齐与基础设施**：抽 `lib/memory-ops.js`（预算、原子 batch、唯一子串、威胁扫描、版本锁）；确认 `evolve.js`/`memory2.js` 导出与清理；修 `ouk_evolve` 与实际提示词漂移；`memoryItems` helper 抽到 core。
2. **P1 Stage A**：实现 `lib/self-evolve.js`（增量游标/JSON 协议/预算/去重/回滚/审计），接 `engine` 回合结束与 `index.js`；加 settings 与单元测试。
3. **P2 注入与快照**：`brain.js`/`persona.js` 动态记忆块（USER 画像 + 触发 top3 + lessons），保证 system prompt 稳定、回合快照一致；测不跨用户泄漏与字数上限。
4. **P3 设置页/API**：`readEvolve`/`runEvolve`、`state.evolve`、客户端卡片与 SSE 刷新。
5. **P4 Stage B**：prompt nudge（每 N 轮提醒）+ 空闲定时整理（合并/淘汰/去重），每日上限。
6. **P5 Stage C**：技能草稿与主人确认/复用后提升，默认关闭；最后再评估是否需要会话摘要缓存。
7. **验收**：全量测试 + 假 LLM 的 20 轮脚本统计 token/字符，对照 5%–20% 目标后提交。

## 10. 实施状态（2026-12-18）

P0–P5 已落在 `feat/self-evolution` 分支：`lib/memory-ops.js`、`lib/self-evolve.js`、设置/API/客户端卡片/引擎接入/提示注入/技能草稿与主人提升均已实现，默认 `selfEvolve=true`、`evolveSkills=false`。

- 全量测试：`node --test test packages/delta/test` 183 条通过。
- 20 轮假 LLM 脚本（每轮 1 条用户消息 + 1 条回复，`evolveMinEntries=4`、冷却 0）：主 prompt 309,627 字符，后台反思 10 次共 7,191 字符，额外字符比约 2.3%（低于 5%–20% 预估；阈值/冷却/每日上限可调）。
- 手动验证入口：设置页「核心」→ 自我进化卡片（用量、教训、每人立即反思/整理、技能草稿提升）。
