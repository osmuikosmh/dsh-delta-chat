# 2.0 发布检查单

这份清单写给「把 2.0 装进真实 profile」的人（1.x 用户升级、或新机器第一次装）。

## 1. 安装

```jsonc
// ~/.dsh/profiles/<name>/package.json
{
  "dependencies": {
    "dsh-ouk-core": "link:/data/data/com.termux/files/home/dsh_ext/packages/core",
    "dsh-ouk-delta-chat": "link:/data/data/com.termux/files/home/dsh_ext/packages/delta"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-ouk-core"
      ]
    }
  }
}
```

- `dsh-ouk-core` 的 `cordis.patch.yml` 会同时插入 `dsh-ouk-core` 与 `dsh-ouk-delta-chat` 两个插件（后者 `inject: [oukCore]`）。因此**只要 `dsh-ouk-core` 出现在 `bundles` 里**，Delta Chat 适配器就会一起加载。
- 必须把 1.x 的 `dsh-delta-chat` 从 `bundles` 和 `dependencies` 里去掉：两个适配器同时在线会争用同一个 Delta 账号的 `accounts.lock`。
- 只想装内核（不要 Delta Chat）：把 `packages/core/cordis.patch.yml` 里 `dsh-ouk-delta-chat` 那段删掉，或给那段加 `disabled: true`。

## 2. 迁移旧数据

首次启动时如果 `~/.dsh/delta-chat/` 存在，会自动复制到 `~/.dsh/ouk/`（源目录原样保留）。想看计划：

```text
ouk_migrate({ dryRun: true })
```

迁移做这些事：

- `chats` → `conversations`，键从 `14` 变成 `delta-chat:14`；
- `chats[].addr` / `workspaceAddr` / 指纹 → `people` 与 `identities`，主人的多个地址合并成一个人；
- `history`、`memory`、`longMemory`、`mem`、`mood`、`moodAt`、`memoryUpto` 原样带过去；
- `users/<地址或指纹>` → `people/<personId>/workspace`（1.x 的 `memory/` 落到 `people/<personId>/memory`，不进入朋友的 cwd）；
- `prompts/`、`avatar.png`、`audit.jsonl`、`config.json`（存成 `legacy-config.json`）一并复制；
- **不恢复** 1.x 的会话 id：那些会话的 cwd 在旧目录，挂到新工作区会被拒绝，新会话从历史 + 记忆重新开始。

强制重跑：`ouk_migrate({ force: true })`（会覆盖 `~/.dsh/ouk` 下同名文件）。

## 3. 启动检查

```bash
# 单元测试 + 提示词冒烟
node --test packages/core/test packages/delta/test
node test/smoke.mjs
```

真实 profile 里逐项确认：

| 检查 | 期望 |
| --- | --- |
| 设置页卡片 | 只有 `Ouk core`，五个 Tab 都在 |
| 「适配器」Tab | 有 `delta-chat`，状态「运行中」、地址正确 |
| 「用户」Tab | 主人只有一个，旧地址都在 identities 里 |
| 「记忆」Tab | 每个会话的历史条数、长期记忆、心情与 1.x 一致 |
| 「时间」Tab | 日程按「距现在」排序，可新建/编辑/取消 |
| 发一条消息 | 收到回复，audit 出现 `message.in → judge? → out.sent` |
| 好友会话 | 只会 `/reply`，越界路径被拒（`judge.path_denied`） |

## 4. 回滚

- 数据：迁移前的 `~/.dsh/ouk` 改名即可（旧 `~/.dsh/delta-chat` 从未被修改）。
- 插件：把 profile 的 bundles 换回 `dsh-delta-chat`，重启。
- 旧数据仍在 `~/.dsh/delta-chat/`，1.x 可以直接接着用。

## 5. 已知取舍

- 1.x 的 `delta_chat_start/stop` 映射成内核总开关（`ouk_start` / `ouk_stop`）；适配器启停走设置页开关。
- 好友的 shell 与文件访问被限制在自己的工作区；`/etc`、`/sdcard`、`~/.dsh` 等路径在判断模型之前就被拒绝。
- 会话标题为 `[对话] <最新一句>`，工作区标题为 `OC · 名字(适配器 · 会话ID)`。
