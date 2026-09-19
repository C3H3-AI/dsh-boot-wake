# 贡献指南 · dsh-boot-wake

感谢你有兴趣改进这个插件！本文档说明**如何在本仓库写代码**。

> 插件做什么、怎么配置，请看 [README](README.md)。本文只讲开发。

---

## 快速开始

```bash
git clone https://github.com/C3H3-AI/dsh-boot-wake.git
cd dsh-boot-wake

# 没有安装步骤 —— 本插件零依赖
node --test test/*.test.js   # 运行全部单元测试（71 个用例）
npm test                     # 同上
npm run check                # 语法检查（node --check 三个入口文件）
```

**没有 `npm install`。** 运行时不依赖任何第三方包，测试只用 Node 内置的
`node:test`。如果你发现自己在往 `package.json` 的 `dependencies` 里加东西，
先停下来想一想 —— 零依赖是这个项目的**特性**，不是巧合。

### 环境要求

| 项 | 要求 |
|---|---|
| Node | 20+（CI 在 20 和 22 上跑矩阵） |
| DSH | `>=0.1.0-rc.8`（见 `package.json` 的 `dsh.engines`） |

跑测试**不需要**安装 DSH —— 这正是下面「代码约定」要达到的效果。

---

## 代码约定

### 约定的核心：纯逻辑与运行时分离

这是本仓库**最重要**的一条约定：

```
lib/core.js   ── 纯逻辑：决策、去抖、校验、写锁、调度
                 · 不 import DSH，不读全局状态，不直接碰网络/定时器
                 · 输入 → 输出，可被 test/ 直接 import 并断言
                 · 对外导出的函数要能被单独调用

lib/index.js  ── DSH 运行时装配：注入 gateway / timer / webServer
                 · 注册 /api/boot-wake 路由
                 · 保存配置、管理进程 PID
                 · 尽量薄 —— 只做「接线」，不做决策

lib/client.js ── 设置面板 UI（ctx.slots.inject('settings.section')）
```

**判断标准**：当你想写 `if (someCondition)` 来做业务决策时，这个 `if`
大概率应该住在 `core.js` 里，`index.js` 只负责把结果接到 DSH 上。

**为什么这么分？** 因为 DSH 运行时无法在单元测试里廉价地启动。
把逻辑挤进 `index.js` 意味着它只能靠手动跑 DSH 来验证 —— 那正是本项目在
0.1.0 → 0.2.0 之间踩过的坑。0.2.0 的重构把逻辑抽到 `core.js` 后，
71 个用例全部在毫秒级跑完。（这次重构用 20,000 组随机场景做了差分测试，
确认对外行为逐字不变。）

### 不改对外行为

**默认约束：你的改动不应改变插件的对外行为。**

对外行为包括：

- 推送到目标会话的消息内容、时机、顺序、条数
- `/api/boot-wake` 的请求/响应结构
- `config.json` 与 `state.json` 的字段名与语义
- 配置字段的默认值

觉得某个行为是 bug、想改？**完全可以** —— 但要：

1. 在 PR 里**明确声明**这是有意的行为变更；
2. 在 `CHANGELOG.md` 的 `Changed` 段落里写清楚；
3. 同步更新 README 与受影响的测试。

> **特别注意 README 里的「已知行为（非 bug，勿误改）」**：重启当天会收到
> 2 条消息（先 `rebootMessage`，约 45 秒后补一条 `dailyMessage`）。
> 这是重构前就存在的既有行为，被 `test/core.test.js` 中的 `[特征化]`
> 用例锁定。若要让重启当天不再补发，需要**同时**改那 3 个用例，
> 并在 PR 中说明。

### 测试怎么写

用 `node:test` + `node:assert/strict`：

```js
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { somePureFn } from '../lib/core.js';

describe('功能分组', () => {
  test('描述期望行为', () => {
    assert.equal(somePureFn('input'), 'expected');
  });
});
```

需要临时目录时用 `fs.mkdtemp(path.join(os.tmpdir(), 'boot-wake-test-'))`，
并在 `afterEach` 里清理（参考 `test/core.test.js` 现有写法）。

**命名注意**：Node 默认的测试收集 glob 包含 `**/test.js` 和
`**/*-test.js`（**任意深度**）。如果你以后新增一个「手动运行、不该被自动
执行」的脚本，**不要**用这两种命名。CI 已用
`node --test test/*.test.js` 限定范围作为护栏，但本地若跑裸 `node --test`
仍会命中它们。

**新写的测试必须做过变异验证**：故意把实现改回旧写法，测试要能变红。
一个永远会通过的测试没有价值 —— 它只会给你虚假的安全感。
本仓库现有的每个回归测试都经过这一步。

### 注释与语言

- 代码注释用**中文**，与现有风格一致。
- 提交信息（commit message）用**英文**，遵循
  [Conventional Commits](https://www.conventionalcommits.org/)：
  `fix:` / `feat:` / `docs:` / `refactor:` / `chore:` / `test:`。
- README 与本文档用**中文**（面向中文用户）。

---

## 提交前 checklist

复制到你的 PR 描述里逐条打勾：

- [ ] `node --test test/*.test.js` 全绿（71 个用例），且**新增**的用例确实覆盖了本次改动
- [ ] `npm run check` 通过（三个入口文件语法正确）
- [ ] 新逻辑写在 `lib/core.js`（纯逻辑），而不是塞进 `lib/index.js`
- [ ] 若改了对外行为：已在 PR 中声明，并更新 README + CHANGELOG
- [ ] 未触碰 `package.json` 的 `version` 字段
- [ ] 未提交 `state.json`、`node_modules/`、`*.log`、`*.bak*` 等（见 `.gitignore`）
- [ ] 已阅读 README 的「已知行为」一节，确认没有把既有行为当 bug 改掉
- [ ] 变更单一主题 —— 一个 PR 只做一件事

---

## 提交 PR

1. 从 `master` 开一个分支：
   ```bash
   git checkout -b fix/debounce-on-restart-day
   ```
2. 提交（英文 Conventional Commits）：
   ```bash
   git add ...
   git commit -m "fix: stamp dailyDay after a successful reboot wake"
   ```
3. 推送到你的 fork，开 PR。
4. **CI 必须在 Node 20 与 Node 22 上都通过**（见 `.github/workflows/ci.yml`）。
   CI 会跑 `npm run check` 和 `node --test test/*.test.js`；任何一步失败，CI 就失败。

维护者发布版本时请见 [`docs/RELEASING.md`](docs/RELEASING.md)。

---

## 报 Bug / 提需求

请使用仓库的 issue 模板。报 bug 时尽量提供：

- DSH 版本、插件版本、Node 版本、操作系统
- `~/.dsh/boot-wake/config.json`（**sessionId 请打码**）
- `curl http://127.0.0.1:3080/api/boot-wake` 的返回
- 相关日志片段

---

## License

贡献即表示你同意以本项目的 [MIT License](LICENSE) 发布你的代码。
