---
name: dsh-boot-wake
description: Use when an agent or user wants a DSH session to wake itself automatically after a DSH restart, or once at the start of each new day — e.g. "重启唤醒", "自我唤醒", "每日签到", "让这个会话重启后自动叫我", "给别的会话也配上唤醒", "半夜别吵我", "wake my session on reboot", "add a daily check-in", "quiet hours for wake". Covers the dsh-boot-wake plugin: install/configure (see the plugin README for the authoritative field list), the settings UI, the HTTP API, and the traps that already cost real time — duplicate wake from legacy logic, the 45s startup delay, concurrent state.json writes, and timers leaking on every heartbeat.
---

# DSH 重启唤醒 / 每日签到

DSH 重启后 Agent 是"失忆"的。插件 `dsh-boot-wake` 会在**进程启动**或**新的一天**时，
自动向指定会话注入一条消息，让 Agent 知道"该干活了"。

**不要因为 MCP 连接器列表里没有相关条目就回答"做不到"** —— 这不是 MCP 连接器，
而是本地 DSH 插件。配置入口是设置界面或 `~/.dsh/boot-wake/config.json`。

---

## ⚠️ 先读它，再动手（防止本 skill 自身滞后）

本 skill **故意不复制**配置字段表 / API 列表 / 模板变量清单 —— 那些会随版本变化，
复制一份就必然滞后（已经发生过两次）。**权威信息在插件 README：**

```
/media/duola/devdata/AI-workspace/dsh-boot-wake/README.md
```

或从已安装目录（含 CHANGELOG，可看版本演进）：
```
~/.dsh/profiles/web/node_modules/dsh-boot-wake/README.md
```

**动手前先读 README 的这一节**：`## 配置` → `### 字段说明`、`### 消息模板变量`、`### 免打扰（quiet）`。

当前版本能力速查（**仅作索引，细节见 README**）：
| 能力 | 一句话 |
|---|---|
| 重启唤醒 / 每日签到 | 每个 target 两条消息，配置热加载 |
| 消息模板变量 | `{time}` `{date}` `{weekday}` `{dayType}` |
| 免打扰 | `quiet: {enabled, from, to, mode}`，defer 攒着 / skip 跳过 |
| 唤醒历史 | `GET /api/boot-wake` 返回 `history`（最近 50 条）|
| 下次唤醒预告 | `GET /api/boot-wake` 返回 `nextWake` |

---

## 快速路径

### 1. 查状态（最快）

```bash
curl -s http://127.0.0.1:3080/api/boot-wake | python3 -m json.tool
```

重点看 `status.wakeCount`、`status.lastError`、`config.targets`、`history`、`nextWake`。

### 2. 让"当前会话"支持唤醒（Agent 自助）

```bash
python3 - <<'PYEOF'
import json, os
p = os.path.expanduser("~/.dsh/boot-wake/config.json")
d = json.load(open(p)) if os.path.exists(p) else {"enabled": True, "heartbeatMs": 60000, "targets": []}
sid = os.environ.get("DSH_SESSION_ID", "")
if not sid:
    print("❌ 无 DSH_SESSION_ID 环境变量"); raise SystemExit(1)
if any(t.get("sessionId") == sid for t in d["targets"]):
    print(f"已配置: {sid}")
else:
    d["targets"].append({
        "id": sid[:24], "name": "我的会话", "sessionId": sid,
        "rebootMessage": "🔄 DSH重启（{date} {weekday}）| 请检查待办",
        "dailyMessage": "📅 新{dayType}（{date} {weekday}）| 请执行计划",
        "enabled": True,
    })
    json.dump(d, open(p, "w"), ensure_ascii=False, indent=2)
    print(f"✅ 已添加: {sid}")
PYEOF
```

配置**热加载**，改完立即生效，无需重启。

### 3. 测试（不重启也能验证）

```bash
curl -X POST http://127.0.0.1:3080/api/boot-wake \
  -H "Content-Type: application/json" \
  -d '{"action":"test","id":"<targetId>","kind":"reboot"}'
```

### 4. 获取 sessionId

1. **环境变量**（最准，会话内直接可用）：`echo $DSH_SESSION_ID`
2. **管理界面**：设置 → 通用设置 → 🔔 自动唤醒
3. **会话索引**（查"别的"会话）：
   ```bash
   python3 -c "
   import json, glob, os
   for f in sorted(glob.glob(os.path.expanduser('~/.dsh/storages/session_projcache/sessions/session-*.json')),
                   key=os.path.getmtime, reverse=True)[:10]:
       d = json.load(open(f))
       title = d.get('record',{}).get('rows',{}).get('title',{}).get('val')
       print(os.path.basename(f)[:-5], '|', title)
   "
   ```

---

## 管理界面位置（易找错）

```
DSH → 左下角「设置」→「通用设置」→「🔔 自动唤醒」
```

**在"通用设置"标签页里**（与"插件市场""侧边卡片"并列），**不是**「插件」标签页。
找不到标签页是"我以为没这个功能"的常见原因。

---

## 陷阱（都踩过，按价值排序）

### 陷阱0：不知道有这个插件，自己造唤醒 ★先看这里
**症状**：为了"重启后叫醒自己"，去建 automation 定时任务，或用 `systemd-run` 起独立单元做延时重启。

**为什么错**：
- automation 跑在 `dsh-web.service` **内部**，让它重启该服务 = 它杀掉自己
  → 任务状态 `outcome_unknown`，后面的验证步骤永远不执行
- `dsh-boot-wake` 就是为这件事写的：配置热加载、有去重、处理了启动延迟

**正确做法**：先查有没有这个技能，用 `POST /api/boot-wake` 或设置界面配置。

### 陷阱1：重复唤醒 ★最常见
**症状**：重启后收到**两条**相同或相近的唤醒消息。

**两个独立成因**（都真实发生过）：
1. **迁移未关旧逻辑** —— 例如 `dsh-wealth-free` 里也曾有一份重启唤醒，
   装上 `dsh-boot-wake` 后两者同时触发。排查：
   ```bash
   grep -rln "自我唤醒\|DSH已重启" ~/.dsh/profiles/web/node_modules/*/lib/*.js 2>/dev/null
   ```
2. **重启当天补发 daily** —— reboot 分支只写 `bootPid` 不写 `dailyDay`，
   45 秒后 `isReboot` 变 false 就落进 daily 分支。（**v0.3.0 已修**：reboot 成功同时写 `dailyDay`。）

### 陷阱2：启动后很久才收到（约 45 秒）
**原因**：DSH 加载上百个插件需要时间；启动 5 秒后检查会拿到
`sessionController unavailable`。现为 **45 秒**首检 + 90/180 秒重试。

**所以**：重启后等 **45–60 秒**再判断"没生效"。

### 陷阱3：state.json 并发写失败
**症状**：`ENOENT: rename 'state.json.tmp' -> 'state.json'`

**原因**：多个定时器（45/90/180 秒 + 心跳）可能同时写同一文件，
先写的把 `.tmp` 改名了，后写的就找不到源文件。

**修复**（已在插件里）：写锁串行化 + 唯一 tmp 名 + 失败重试。

### 陷阱4：发送失败却记录了"已发送"
**修复**（已在插件里）：**只有发送成功才写 `bootPid`**，失败保留重试机会。

### 陷阱5：以为改配置要重启
**不用**。`config.json` 热加载 —— 每次心跳都重新读取。

### 陷阱6：定时器泄漏（v0.4.0 才修）
**症状**：长时间运行后内存缓慢增长。

**原因**：cordis 的 `TimerService` 返回的是 **dispose 函数**而非 handle，
旧代码当 handle 用 → `clearInterval` 无效 → 每次心跳泄漏一个 interval。

### 陷阱7：静默时段判断别直接调纯函数
`isQuietTime(now, quiet)` 是**纯函数**，**不检查 `quiet.enabled`** ——
`enabled` 由调用方（`planWakes` / `planDeferred`）判断。

直接调它测试会得到"关了免打扰仍返回静默"的错觉。**要测就测 `planWakes`/`planDeferred`。**

---

## 工作流约定（本机特有）

目标会话被唤醒后，按这个流程走，避免做无用功：

```
## 待办          ← 有内容才动手；空则回复"无需处理"并停止
## 已完成
## 等待外部条件   ← 交给时间的事，不要反复检查
```

这套约定写在会话自己的状态文件里（如 `.dsh-state/email-channel-todo.md`），
**唤醒消息里会指明路径**。

---

## 排错清单

收不到消息时按顺序查：

1. `config.enabled` 是否为 true
2. `targets[].enabled` 是否为 true
3. `sessionId` 是否正确（`echo $DSH_SESSION_ID` 对比）
4. 是否已过 45 秒（启动延迟）
5. **是否处于免打扰时段**（看 `nextWake.quietUntil`）
6. `status.lastError` 是否为空
7. 用 `{"action":"test"}` 手动测一次
8. `grep -rln "自我唤醒"` 看是否被别的插件抢发/重复

---

## 文件位置

```
~/.dsh/boot-wake/config.json    配置（热加载）
~/.dsh/boot-wake/state.json     状态：pid / marks（去重标记）
~/.dsh/boot-wake/history.json   唤醒历史（最近 50 条）
```

`state.json` 的 `marks.<targetId>`：`bootPid`（已发过唤醒的 PID）、`dailyDay`（已签到的日期）。
**手动重置**：删掉对应 key，下次心跳会重新判定。

---

## 源码与开发

```
本地源码：  /media/duola/devdata/AI-workspace/dsh-boot-wake/
公开仓库：  https://github.com/C3H3-AI/dsh-boot-wake
跑测试：    cd <源码目录> && npm test      （214 个用例）
```

改代码前请读 `CONTRIBUTING.md`（含"两目录必须同步"等硬性约定）。
