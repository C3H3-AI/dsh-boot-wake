# 发布流程 · dsh-boot-wake

本文档面向**维护者**，说明如何发布一个新版本。

> 想贡献代码请看 [CONTRIBUTING.md](../CONTRIBUTING.md)。

---

## 当前发布状态

| 项 | 值 |
|---|---|
| 已发布版本 | `0.2.0`（git 仓库） |
| **npm 上是否存在** | ❌ **否** —— `npm view dsh-boot-wake` 返回 404（核对于 2026-09-19） |
| git tag | 无（历史版本未打 tag） |
| 分发方式 | `dsh plugin --profile web add <本地路径或 git url>` |

> ⚠️ **注意**：插件目前**没有**发布到 npm。README 中提到的
> `dsh plugin add dsh-boot-wake` 依赖 npm 包存在，在该包真正发布前不适用。
> 首次发布 npm 的步骤见下方「路径 B」。

---

## 版本号规则（SemVer）

格式 `MAJOR.MINOR.PATCH`，遵循 [语义化版本](https://semver.org/lang/zh-CN/)：

| 场景 | 递增位 | 示例 |
|---|---|---|
| 修复 bug，对外行为不变 | `PATCH` | `0.2.0` → `0.2.1` |
| 新增向后兼容的功能 | `MINOR` | `0.2.0` → `0.3.0` |
| 破坏性变更（配置字段改名、API 结构变化、行为不兼容） | `MAJOR` | `0.2.0` → `1.0.0` |

### 关于本项目 `0.x` 阶段的约定

当前主版本号是 `0`，意味着 API 尚未稳定。按 SemVer 规范，`0.x` 的
`MINOR` 位可以承载破坏性变更。**但本仓库自加更严格的约束**：

> **只要可能，就优先把破坏性变更放在 `MINOR` 位，并在 CHANGELOG 中明确标注
> "Breaking"，同时给出迁移说明。** 不要因为「反正是 0.x」就悄悄改行为。

**`1.0.0` 的含义**：配置格式与 `/api/boot-wake` 响应结构承诺稳定。

### 版本号的唯一来源

`package.json` 的 `version` 字段是**唯一权威**。CHANGELOG 的标题、
git tag 名必须与之一致。

---

## 发布前 checklist

按顺序执行，**不要跳步**。

### 1. 确认 CI 全绿

```bash
# 在 master 上
git checkout master && git pull
```

打开 GitHub 的 Actions 页面，确认最新一次 CI 在 **Node 20 与 Node 22
上都通过**。CI 会在 `npm run check` 或 `node --test test/*.test.js` 失败时变红 ——
红灯状态下不要发布。

### 2. 本地复跑测试

```bash
cd dsh-boot-wake
npm run check                # 语法检查
node --test test/*.test.js   # 期望：71 个用例全绿
```

确认输出的 `# pass` 与 `# fail 0` 符合预期。

### 3. 更新 CHANGELOG.md

在 `## [Unreleased]`（若存在）或文件顶部新增一段：

```markdown
## [0.2.1] - 2026-09-20

### Fixed
- 描述这个修复。（附 issue 编号，如 `(#42)`）
```

段落用 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/) 的分类：
`Added` / `Changed` / `Deprecated` / `Removed` / `Fixed` / `Security`。

日期用 `YYYY-MM-DD`。

### 4. 更新 README

检查以下位置是否需要同步：

- [ ] 「开发与测试」一节的用例数量（当前写的是 71）
- [ ] 配置字段表（若有新增字段）
- [ ] 故障排查表（若修复的是某个已知现象）
- [ ] 「已知行为」一节（若行为有变，**必须**同步，否则会误导贡献者）

### 5. 检查 `files` 白名单

`package.json` 的 `files` 决定打包进 tarball 的内容：

```json
"files": ["lib", "test", "cordis.patch.yml", "README.md", "LICENSE", "CHANGELOG.md"]
```

- [ ] 新增的顶层文件若需要随包分发，记得加进来
- [ ] `CONTRIBUTING.md` 与 `docs/` **有意不**随 npm 包分发（面向贡献者，
      从 git 仓库阅读即可）；若你想让它们进包，在此显式添加

用 `npm pack --dry-run` 预览实际打包内容：

```bash
npm pack --dry-run
```

确认没有 `state.json`、`node_modules/`、`.git/` 等混进去。

### 6. 提升版本号

```bash
npm version patch --no-git-tag-version   # 或 minor / major
```

> 用 `--no-git-tag-version`：本仓库**刻意**不用 `npm version` 自动打 tag，
> 因为打 tag 是发布流程的最后一步，需要先确认前面的步骤都过了。

确认 `package.json` 的 `version` 与 CHANGELOG 标题一致。

### 7. 提交并推送

```bash
git add package.json CHANGELOG.md README.md
git commit -m "chore(release): v0.2.1"
git push origin master
```

等 CI 在 master 上再次变绿。

### 8. 打 tag 并推送

```bash
git tag -a v0.2.1 -m "v0.2.1"
git push origin v0.2.1
```

Tag 名**必须**带 `v` 前缀且与 `package.json` 的 version 一致
（`v0.2.1` ↔ `"version": "0.2.1"`）。

### 9. 创建 GitHub Release

在 GitHub 的 Tags/Releases 页面，基于刚推的 tag 创建 Release：

- 标题：`v0.2.1`
- 正文：直接复制 CHANGELOG 中该版本的内容
- 用户按 `dsh plugin --profile web add <路径或 git url>` 安装

---

## 路径 A：发布到 GitHub（常规）

即上面的完整 checklist。这是本项目当前的**默认发布方式**。

用户安装：

```bash
dsh plugin --profile web add https://github.com/C3H3-AI/dsh-boot-wake
# 或克隆到本地后
dsh plugin --profile web add /path/to/dsh-boot-wake
```

---

## 路径 B：首次发布到 npm（尚未执行）

> ⚠️ 截至 2026-09-19，**`dsh-boot-wake` 尚未发布到 npm**。
> 下面是从零开始的首次发布步骤。

### B.1 前置检查

```bash
# 确认包名在 npm 上仍可用（应返回 404）
npm view dsh-boot-wake

# 确认已登录，且是拥有 @scope 或该名字的账号
npm whoami
```

若 `npm view` 不再返回 404，说明包名已被他人占用 —— **停止**，
改名（例如加 scope：`@c3h3/dsh-boot-wake`），并同步更新 `package.json`
的 `name` 与 README 的安装命令。

### B.2 补全 package.json 元数据

首次发布前确认这些字段齐备（当前已具备）：

- [x] `name` / `version` / `description`
- [x] `license`（MIT）
- [x] `repository` / `homepage` / `bugs`
- [ ] `author` —— 建议补成 `"C3H3-AI"` 或带邮箱的完整形式

### B.3 干跑

```bash
npm pack --dry-run     # 检查内容
npm publish --dry-run  # 检查发布配置（不会真的发布）
```

### B.4 发布

```bash
npm publish --access public
```

> 若包名带 scope（`@c3h3/...`），`--access public` 是**必需**的，
> 否则会以私有包发布。

### B.5 验证

```bash
npm view dsh-boot-wake version
```

应返回刚发布的版本号。

### B.6 后续版本（路径 B 的日常做法）

npm 已发布后，此后每次版本沿用「发布前 checklist」，在打完 tag 后追加：

```bash
npm publish
```

**注意顺序**：先 `git tag` + push（让源码可追溯），再 `npm publish`。
若 npm 发布失败，源码侧仍然是干净可重试的。

### 关于 `dsh plugin add <npm 包名>`

README 中写的 `dsh plugin --profile web add dsh-boot-wake` 只有在
npm 上存在该包时才可用。首次发布完成后，请回头确认 README 的这行
不再有歧义（可加注「已发布到 npm」）。

---

## 回滚

### 若刚发布就发现严重问题

**npm 包**

```bash
# 72 小时内可撤销（仅当没有被其他包依赖）
npm unpublish dsh-boot-wake@0.2.1
```

超过 72 小时，`unpublish` 会被拒绝 —— 这时**只能**发一个修复版
（`0.2.2`），并在 CHANGELOG 中说明。`npm unpublish` 会破坏已安装用户的
可复现性，**优先发新版本而不是撤销**。

**git tag**

```bash
git tag -d v0.2.1              # 删本地
git push origin :refs/tags/v0.2.1   # 删远端
```

若该 tag 已创建 GitHub Release，需先在 GitHub 上删除 Release。

**注意**：已经 `git push` 出去的版本，用户可能已经拉取。
回滚 git tag 不会让它们消失 —— 必要时在 README 顶部加醒目提示。

---

## 版本历史

| 版本 | 日期 | npm | 要点 |
|---|---|---|---|
| 0.2.0 | 2026-09-19 | ❌ | 抽 `core.js` 纯逻辑层；71 个单测；修复并发写 / 重复唤醒 / 配置丢失 |
| 0.1.0 | 2026-09-18 | ❌ | 首次发布：重启唤醒 + 每日签到 |
