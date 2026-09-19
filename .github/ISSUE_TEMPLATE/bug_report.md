---
name: Bug report
about: 报告 dsh-boot-wake 的缺陷（唤醒未触发、重复唤醒、报错等）
title: '[Bug] '
labels: bug
assignees: ''
---

<!--
提交前请先确认：
1. 已阅读 README 的「故障排查」一节；
2. 已尝试删除 ~/.dsh/boot-wake/state.json 后重启 DSH；
3. 已确认目标 sessionId 确实存在。
请勿粘贴 sessionId 的完整 UUID —— 可只保留前 8 位。
-->

## 环境

| 项 | 值 |
|---|---|
| DSH 版本 | <!-- `dsh --version`，或 Web 界面「关于」 --> |
| 插件版本 | <!-- package.json 的 version，例如 0.2.0 --> |
| 操作系统 | <!-- 例如 Deepin 23 / Ubuntu 24.04 --> |
| Node 版本 | <!-- `node --version` --> |
| DSH 运行方式 | <!-- 交互式 shell / systemd 服务 / 其他 --> |

## 现象

<!-- 发生了什么？期望发生什么？ -->

**实际行为**：

**期望行为**：

## 复现步骤

1.
2.
3.

## 配置

<!--
粘贴 ~/.dsh/boot-wake/config.json 的内容。
★ 请把 sessionId 的 UUID 打码（保留前 8 位即可）。
-->

```json
{
  "enabled": true,
  "heartbeatMs": 60000,
  "targets": []
}
```

## 状态输出

<!-- 粘贴 `curl http://127.0.0.1:3080/api/boot-wake` 的返回 -->
<!-- 同样请给 sessionId 打码 -->

```json

```

## 日志

<!--
DSH 的日志/终端输出中与 boot-wake 相关的部分。
若无法判断哪些相关，可粘贴报错前后的完整片段。
-->

```

```

## 补充信息

- [ ] 手动删除 `state.json` 后重启，问题依旧
- [ ] 该目标在 config 中 `enabled: true`
- [ ] 重启当天收到过 **2** 条消息（这是已知行为，见 README「已知行为」，**不是 bug**）
