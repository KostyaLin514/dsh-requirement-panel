# dsh-requirement-panel

Tie every DeepSeek Harness conversation to **one requirement directory** — and
see its Git state without leaving the sidebar.

首版围绕 **云效（Yunxiao）+ Git 仓库**：侧栏给每个对话打上该需求目录的提交状态，标题栏一张浮窗显示云效工作项，一键刷新、一键规范标题。后续适配 GitLab / Jira / Linear 等协作工具。

---

## 解决什么问题

如果一个仓库按"一个需求一个目录"组织（例如 `reqs/PROJ-123/requirement.md`），你会遇到两件事：

- 侧栏几十个对话长得一样，看不出**哪个需求还有没提交的改动**；
- 想知道需求状态、负责人、仓库地址，得切出去查云效。

这个插件把这两件事放回侧栏和标题栏：状态按**需求目录**算（不是整个仓库），需求信息来自**云效工作项**。

## 功能

### 1. 侧栏标签（按需求，不按项目）

每行先显示需求编号标签（`PROJ-123`，中性描边），再显示状态标签；两个标签来自同一次轮询，一起更新。

| 标签 | 含义（该需求目录内） |
|---|---|
| 待提交 Dirty | 目录里有未提交改动（含未跟踪文件） |
| 待推送 Unpushed | 目录干净，但有涉及它的提交还没推送 |
| 待拉取 Behind | 目录干净，但上游有涉及它的提交 |
| 无变更 Clean | 目录内没有要提交、推送或拉取的改动 |

鼠标悬停行时用一句话带出编号、数量与分支；同一个仓库里两个不同需求的对话会显示不同状态。

### 2. 需求浮窗（标题栏右上角）

- 云效工作项：**编号**（描边标签，可点跳转）、**状态**、**负责人**、标题
- 工作项描述里的**仓库地址链接**（Codeup / GitLab / GitHub / Gitee）
- 该需求目录的 Git 状态
- 底部两个图标：**刷新**（同时刷新云效单与工作区，编号标签一起更新）、**改用云效标题**，右侧显示更新时间

### 3. 一键改成云效标题

把对话标题改成**云效工作项标题**，去掉方括号标注，不加需求编号（编号已经是浮窗和侧栏里的标签）：

| 云效标题 | 点击后 |
|---|---|
| `【示例】新增导出功能` | `新增导出功能` |
| `【需求】写一个 [草稿] 需求` | `写一个 需求` |
| 工作项标题读不到时 | 退回「原标题去掉方括号标注」 |

去掉的是 `【…】`、`[…]`、`〔…〕`、`［…］`；圆括号内容保留。已经是目标标题时只提示，不发送改名。

## 判定"这个对话是哪个需求"

以**对话自己的证据**为主：

1. 这个对话里出现次数最多的 `reqs/<编号>/` 目录——它写过、读过、讨论过的那个。
2. 次数完全相同时，才用仓库里最新一条点名需求的提交（`docs(req PROJ-xxxx)`）打破平局。
3. 工作区不是 Git 仓库、或对话里从没出现过 `reqs/<编号>/`：不显示任何标签与浮窗内容。

为什么不让"仓库最新提交"直接决定：仓库是所有对话共享的，最新提交往往属于**别的**需求的对话；一旦拿它当全局判据，一次顺带提到的编号就会盖过这个对话真正写的需求。真实现象：一个 26 次提到 A 需求、只顺带提到 B 需求 3 次的对话，因为 B 有更新的提交，被显示成了 B。

## 安装

需要 DSH（`>=0.2.2-rc.5`）与 `git`。

```bash
git clone https://github.com/KostyaLin514/dsh-requirement-panel.git
```

然后在 DSH 里：**插件 → 添加插件 → 本地目录**，选择克隆下来的目录；或让 agent 用 `plugin_manager` 安装该路径。安装后出现在 **插件** 列表，标题为「需求面板与 Git 状态标签」。

## 配置

所有键可选，写在 profile 的 `cordis.patch.yml`（按 id 覆盖插件行）：

```yaml
- id: requirement-panel
  name: dsh-requirement-panel
  config:
    requirementsDir: reqs   # 每个需求一个子目录，名字 = 需求编号
    projects: []            # 只给这些工作区加标签（目录名或绝对路径）；空 = 所有 Git 仓库
    showClean: true         # 是否显示「无变更」；嫌吵可设 false
    refreshMs: 15000        # 轮询间隔
    cacheMs: 3000           # 工作区 git 结果复用时长
    gitTimeoutMs: 4000      # 单次 git 进程超时
    # 以下留空即可：PAT 复用 profile 里 yunxiao MCP 行的 token，组织由 token 自动发现
    apiBase: https://openapi-rdc.aliyuncs.com
    organizationId: ''
    token: ''
```

云效凭据：默认复用 DSH 里已有的 `yunxiao` MCP 行（`@deepseek-ai/dsh-mcp-client`）的 `Authorization`，并用同一 token 调 `/oapi/v1/platform/user` 取得 `lastOrganization`。想单独指定就填 `token` / `organizationId`；换 token 只改 MCP 那一行。

## 隐私与边界

- **只读**：只跑 `git status` / `git log`，从不提交、推送、拉取、fetch。
- **本地**：唯一的网络请求是云效 OpenAPI（用你自己的 PAT，读你有权限的工作项）；不向任何第三方发送数据。
- **读取会话日志**：每个对话读一次（缓存 10 分钟），这是"对话 → 需求"绑定的唯一依据。
- 成本与对话数量无关：每轮每个工作区各跑一次 `status` + 两次 `log`（+ 一次历史）。
- 非 Git 目录、没提到需求目录的对话、纯代码探索子代理：都不显示标签。

## 路线图

- 把工作项读取抽成 provider：`yunxiao`（已实现），计划 `gitlab-issues`、`jira`、`linear`。
- 需求编号识别规则可配置（不只 `reqs/` 前缀与 `ABC-123` 形态）。
- 发布到 npm 与插件市场。

## License

MIT © 2026 Leon Lin
