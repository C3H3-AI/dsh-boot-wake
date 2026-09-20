# 🔔 dsh-boot-wake — 通用「重启自我唤醒」插件

**让任意 DSH 会话在【重启后】或【新的一天】自动被唤醒。**

## 为什么需要它

DSH 重启后，Agent 是"失忆"的 —— 不知道自己是重启上线的。
如果有些工作（盯盘、监控、值守）需要 Agent 主动开始，
就需要一个机制**主动把消息注入会话**。

本插件把这个能力**通用化**：任何工作区、任何会话都能配置。

## 核心机制

```
插件加载
  ↓
记录当前进程 PID
  ↓
与上次持久化的 PID 对比
  ├─ 不同 → 【重启唤醒】推送 rebootMessage
  └─ 相同 → 检查日期
            └─ 新的一天 → 【每日签到】推送 dailyMessage
  ↓
通过 gateway.invoke(session.prompt) 注入目标会话
```

**去抖**：
- 重启唤醒：每个 PID 周期、每个目标只发一次
- 每日签到：每天、每个目标只发一次

## 安装

```bash
dsh plugin --profile web add /path/to/dsh-boot-wake
# 或从 npm（若已发布）
dsh plugin --profile web add dsh-boot-wake
```

安装后重启 DSH。

## 配置

配置文件：`~/.dsh/boot-wake/config.json`

```json
{
  "enabled": true,
  "heartbeatMs": 60000,
  "targets": [
    {
      "id": "wealth",
      "name": "财富自由",
      "sessionId": "session-6e8d9767-f594-4acd-9e21-f3c6e2bb6d20",
      "rebootMessage": "【自我唤醒】DSH已重启，agent上线。防线值守恢复（浪潮65.0/77.8）。请简报系统状态。",
      "dailyMessage": "【每日签到】新交易日开始，请执行今日日计划任务。",
      "enabled": true
    },
    {
      "id": "project-x",
      "name": "另一个项目",
      "sessionId": "session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
      "rebootMessage": "【自我唤醒】项目X agent上线，请检查待办。",
      "dailyMessage": "【每日签到】请检查今日任务。",
      "enabled": true
    }
  ]
}
```

### 字段说明

| 字段 | 说明 |
|---|---|
| `enabled` | 总开关 |
| `heartbeatMs` | 检查间隔（毫秒），默认 60000 |
| `targets[].id` | 目标标识（用于去抖记录）|
| `targets[].sessionId` | **目标会话 ID**（必填）|
| `targets[].rebootMessage` | 重启时推送的消息 |
| `targets[].dailyMessage` | 每日签到时推送的消息（可选）|
| `targets[].enabled` | 该目标是否启用 |
| `targets[].quiet` | 免打扰时段（可选，见下）|

### 消息模板变量

两个消息字段都支持占位符，**发送前**才渲染：

| 占位符 | 渲染为 | 示例 |
|---|---|---|
| `{time}` | 当前时间 HH:MM | `14:30` |
| `{date}` | 日期 YYYY-MM-DD | `2026-09-20` |
| `{weekday}` | 中文星期 | `星期日` |
| `{dayType}` | **交易日 / 休市日** | 周一→`交易日`，周末→`休市日` |

- 未知占位符**原样保留**（不会被替换成空）
- 转义：`{{time}}` → 字面量 `{time}`
- 例：`📅 新{dayType}（{date} {weekday}）| 请执行计划`

> ⚠️ **`{dayType}` 只区分工作日与周末，不判断法定节假日。**
> 元旦、春节、国庆等**法定休市日仍会被判为「交易日」**——
> 一年约 11 个交易日会说错话。**请勿用于交易决策**，或自行覆盖标签。
> A股节假日需要真实交易日历（每年变化），塞进通用插件会引入业务耦合与
> 年度维护负担。需要精确判断的场景，请在你的业务层生成好文案，
> 或调用 `renderTemplate(text, now, { weekday: 'X', weekend: 'Y' })` 自定义标签。

### 免打扰（quiet）

避免凌晨重启把人吵醒：

```json
"quiet": {
  "enabled": true,
  "from": "23:00",
  "to": "08:00",
  "mode": "defer"
}
```

| 字段 | 说明 |
|---|---|
| `enabled` | 是否启用；**新添加的目标默认开启**（23:00–08:00）|
| `from` / `to` | 时段，支持跨午夜（如 23:00 → 08:00）|
| `mode` | `defer`=静默期攒着、结束后补发；`skip`=当天直接跳过 |

> **升级不影响老配置**：没有 `quiet` 字段的目标保持原行为（不静默）。
> 想启用，在设置面板勾选保存即可。

### 如何获取 sessionId

在 DSH Web 中打开目标会话，从 URL 或会话信息中获取。
格式：`session-<uuid>`

## 状态查询

```bash
curl http://127.0.0.1:3080/api/boot-wake
```

返回：
```json
{
  "ok": true,
  "status": {
    "lastTick": "...",
    "bootDetected": true,
    "wakeCount": 3,
    "lastWakeTarget": "wealth"
  },
  "config": { "enabled": true, "targets": [...] },
  "state": { "pid": 12345, "marks": { "wealth": { "bootPid": 12345, "dailyDay": "2026-09-18" } } }
}
```

## 与 dsh-automation 的区别

| 特性 | dsh-boot-wake | dsh-automation |
|---|---|---|
| 触发时机 | **进程启动/日期变化** | 定时（RRULE）|
| 用途 | Agent 上线通知、每日签到 | 定时任务 |
| 是否占会话 | 注入已有会话 | 独立会话 + delivery |

**两者互补**：boot-wake 管"上线"，automation 管"定时"。

## 故障排查

| 现象 | 原因 | 解决 |
|---|---|---|
| 没有唤醒 | targets 为空 | 检查 config.json |
| 唤醒失败 | sessionId 无效 | 确认会话存在 |
| 重复唤醒 | 去抖失效 | 删除 `~/.dsh/boot-wake/state.json` |
| 不触发 | gateway 不可用 | 检查插件 inject |


## 开发与测试

零第三方依赖，使用 Node 内置 `node:test`：

```bash
node --test test/*.test.js   # 214 个用例
npm test             # 同上
npm run check        # 语法检查
```

测试覆盖以下历史 bug 的回归防线（每个都做过变异验证：故意改回旧实现，测试必须变红）：

| 历史 bug | 回归测试所在 suite |
|---|---|
| 并发写 state.json → `ENOENT: rename 'state.json.tmp' -> 'state.json'` | 并发写锁 |
| 启动 5 秒就检查 → `sessionController unavailable` | 调度器 |
| 发送失败仍记录 `bootPid` → 不再重试 | 发送失败不写去抖标记 |

### 代码结构

| 文件 | 职责 |
|---|---|
| `lib/core.js` | **纯逻辑**（决策/去抖/校验/写锁/调度），可被测试直接 import |
| `lib/index.js` | DSH 运行时装配：注入 gateway / timer / webServer，注册 `/api/boot-wake` |
| `lib/client.js` | 设置面板 UI（`ctx.slots.inject('settings.section')`）|
| `test/core.test.js` | 单元测试 |

### 已知行为（非 bug，勿误改）

**重启当天会收到 2 条消息**：先 `rebootMessage`，约 45 秒后再补一条 `dailyMessage`。

原因：重启分支成功后只写 `bootPid` 不写 `dailyDay`，且两个分支是 `else if` 互斥；
下一次心跳时 `isReboot` 已变为 false，于是落入每日签到分支补发。

这是**重构前就存在的既有行为**（已逐字复现验证），因"不改对外行为"的约束而**刻意保留**。
`test/core.test.js` 中的 `[特征化]` 用例锁定了它 —— 若要让重启当天不再补发，
需要同时改那 3 个用例。

## License

MIT

## 参与贡献

- [贡献指南](CONTRIBUTING.md) —— 代码约定、提交前 checklist
- [发布流程](docs/RELEASING.md) —— 面向维护者
