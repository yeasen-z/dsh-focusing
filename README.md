# Focusing

[![npm version](https://img.shields.io/npm/v/dsh-focusing)](https://www.npmjs.com/package/dsh-focusing) [![DSH plugin](https://img.shields.io/badge/topic-dsh--plugin-7a3ef3)](https://github.com/topics/dsh-plugin)

Focusing 是 DeepSeek Harness（DSH）之上的工作区体验层与跨来源证据层。它把 DSH 会话、本机 Codex 记录和 Claude Code 记录放进同一套上下文工作台，支持历史查询、周复盘、四象限待办、交付物、协作室和跨会话交接。

Focusing 由两层组成

- **看板能力层**始终提供数据、索引、历史工具、周复盘服务、待办、交付物和历史顾问。
- **Focusing Theme** 是可开关的视觉层，默认开启。它提供 App Shell、工作区侧栏、顶部会话标签、窗口入口和界面样式覆盖。

## 0.3.0-dev.2（2026-12-31）

- Theme 改为单一开关。关闭后看板页面仍可使用，视觉层会在重启 DSH 或重载插件后停用。
- 顶部会话标签按工作区聚合，支持彩色工作区胶囊、折叠与展开。折叠后保留当前会话和运行中、待批准、未读状态提示。
- 顶部标签栏挂到窗口最外层 overlay 层，从会话列左缘横跨到窗口右缘；右侧栏打开时不再挤窄或截断标签。会话 Header 全宽排布，右侧栏从整个 Header 下方开始并与正文顶部齐平。
- 四象限待办的新建和编辑统一改为居中弹窗，支持取消、关闭、Esc、遮罩关闭、保存错误和冲突提示。
- 更新界面偏好、README 和发布元数据，兼容 DSH `>=0.3.0-rc.5 <0.4.0`。

完整变更见 [CHANGELOG.md](CHANGELOG.md)。

## 从哪里开始

| 目标 | 入口 |
|---|---|
| 查看最近项目、活动和交接 | **工作台** |
| 按工作区浏览 DSH、Codex 和 Claude Code 会话 | **上下文记录**或可选的工作区侧栏 |
| 查询“上周做了什么”或某个问题的历史结论 | 原生 DSH 会话中的历史工具和 `history-ask` Skill |
| 生成带证据的日报或周报 | **日报与周报** |
| 管理个人任务和进度 | **四象限待办** |
| 比较多个会话并形成交接简报 | **协作室** |
| 查看会话生成的文件 | **交付物** |
| 保存外部来源的稳定版本 | 会话中的**链接快照** |
| 查看当前会话可手动使用的技能 | 会话中的**已配置 Skills** |

## 核心能力

### 工作台与工作区

![工作台：本周概览、活动日历与最近记录](docs/images/workbench.webp)

工作台显示最近活动、活跃会话、待办和交接入口。工作区首页按当前工作区列出 DSH 原生会话和导入来源记录，可直接回到 DSH 会话或查看上下文。

在 **设置 → 界面** 开启工作区侧栏后，侧栏会按工作区分组展示 DSH 会话、Codex 记录和 Claude Code 记录。关闭该开关或卸载插件后恢复 DSH 原生侧栏。

### 上下文记录与外部会话交接

![上下文记录：来源、工作区和项目筛选](docs/images/context-records.webp)

上下文记录支持 DSH、Codex 和 Claude Code 来源，按工作区、项目、来源和标签筛选。Codex 与 Claude Code 导入是只读的。Focusing 可以基于记录生成交接文档，并把交接草稿放入新的 DSH 会话输入框供检查和发送。

交接内容包含历史资料、来源引用和必要的工作背景。它不会恢复外部工具的完整运行状态，也不实现 Codex 或 Claude Code 的原生 resume。

### 周复盘与历史查询

![日报与周报：范围、证据和历史报告](docs/images/digests.webp)

周复盘页面使用 DSH Schedule 管理每周任务。Focusing 不自行调度任务，只负责创建、更新、暂停、恢复、立即运行和删除 DSH Schedule 任务，并保存已投递报告的轻量账本。

`focus_week_evidence` 是只读的确定性证据工具。它按 ISO 周或显式时间范围，汇总会话、工作区、项目、改动文件、命令、验证命令、失败、未完成会话、待办和覆盖警告。证据包也会附带上一期报告中的未闭环事项，供新报告逐项对照。

原生历史工具默认开启，可在任意 DSH 会话中使用

- `focus_list_sessions` 按关键词、时间、来源、项目和工作区检索历史会话。
- `focus_read_session` 读取会话原始事件或从命中事件开始读取。
- `focus_activity` 统计查询区间内的轮次、工具调用和会话，并提供每日分页明细。

`history-ask` Skill 负责把这些只读工具用于历史问题。查询结果受分页、来源可读性和事件格式影响。大范围报告会压缩上下文，活动量不能直接表示工时。

### 四象限待办

四象限待办按“重要 × 紧急”管理个人任务，支持说明、项目、截止日期、进度、完成、恢复和删除。页头快速添加、象限右上角新增和任务编辑都使用居中弹窗。弹窗支持取消、右上角关闭、Esc、遮罩关闭、保存错误和版本冲突提示。

待办保存在当前 DSH profile 的 `dsh-focusing.todos.json`，不依赖会话或模型。

### 交付物、协作室与链接快照

![交付物：按会话查看可浏览文件](docs/images/digests.webp)

交付物页面集中展示会话通过 DSH `present` 产生的文件，以及工具创建的 HTML、SVG、PDF、图片、视频、表格和文档。每次列出都会校验文件是否存在，并支持复制路径、预览和打开原会话。

![协作室：比较多个会话并生成简报](docs/images/collaboration.webp)

协作室允许选择多个会话进行讨论，并生成交接简报。参与者可以使用插件设置的模型，也可以单独指定模型。

链接快照保存外部来源的不可变版本，支持更新当前版本、查看历史版本和分页读取。更新使用版本比较，过期提交会返回冲突。

## 视觉 Theme 与界面开关

![界面设置：Theme 与独立界面偏好](docs/images/interface-settings.webp)

在 **设置 → 界面** 使用 **Focusing Theme** 开关

- Theme 开启时，Focusing 提供 App Shell、页面画布、窗口入口、工作区侧栏、顶部会话标签和其他视觉增强。
- Theme 关闭时，看板页面和看板能力层仍然可用。App Shell、窗口入口、顶部会话标签、工作区侧栏、侧栏字号覆盖和窗口入口会停用。
- Theme 的保存值在下次重启 DSH 或重载插件时应用。设置弹窗会显示生效提示。
- Theme 关闭后，可从 **打开 Focusing 设置** 恢复设置入口。

![顶部会话标签：按工作区聚合](docs/images/session-tabs.webp)

顶部会话标签按工作区分组。同一工作区的会话会显示在同一组中，组前显示带颜色的工作区胶囊。点击胶囊可以折叠或展开该组。折叠状态保存在浏览器本地，当前激活会话仍保持可见，并显示组内隐藏数量和运行、待批准、未读状态。没有工作区的会话保持普通标签样式。

标签栏挂在窗口最外层，横跨整个窗口宽度，右侧栏在任何宽度下都不会遮挡或截断它。会话 Header（视图标签在左，创造模式、IDE 模式、更多和面板开关在右）同样横跨窗口排布；右侧栏从整个 Header 下方展开，与正文顶部齐平。窗口变窄时，标签在栏内横向滚动。

在安装了 dsh-remote 并进入它的「IDE 模式」时，Focusing 的顶部会话标签栏仍显示在最上方并可点击；IDE 占用顶栏下方区域，聊天栏沿用普通模式的工具与视图标签排布（宽度不足时自动换行）。该兼容通过 CSS 读取 dsh-remote 的 `data-rw-ide-*` 属性实现，不修改 dsh-remote 本身。进入前会检查已安装的 dsh-remote 版本（当前验证 `2.9.0`、`2.9.1`）和所需的 DOM 契约；不兼容时阻止进入 IDE 模式并提示。

其他界面开关的默认值如下

| 开关 | 默认值 | 作用 |
|---|---:|---|
| Focusing Theme | 开启 | 控制 Focusing 的视觉层 |
| 最近会话标签 | 开启 | 显示顶部会话标签栏 |
| 工作区侧栏 | 关闭 | 用 Focusing 侧栏替换 DSH 原生侧栏 |
| 调整左侧栏字号 | 关闭 | 覆盖 DSH 侧栏的字体大小 |
| 旧版报告生成与模板编辑 | 关闭 | 恢复迁移期旧报告的生成和编辑入口 |
| 原生会话历史工具 | 开启 | 注册三个只读历史工具 |
| 隐藏 Focusing 历史问答页 | 开启 | 使用原生会话历史工具和 `history-ask` |

## 安装、升级与开始使用

### 版本要求

当前包声明支持 DSH `>=0.3.0-rc.5 <0.4.0`。DSH 的预发布版本匹配包含 `0.4.0-rc.1` 等 `0.4.0` 预发布版本，`0.4.0` 正式版本不在此范围内。当前版本已在本机 DSH `0.4.0-rc.1` Electron 运行时完成历史顾问兼容验证。

### 从 npm 安装

在 DSH 的 **插件 → 添加插件** 中搜索或输入

```text
dsh-focusing@dev
```

也可以指定版本

```text
dsh-focusing@0.3.0-dev.2
```

预发布版本使用 npm `dev` dist-tag，`latest` 仍指向稳定版本。安装并启用 Focusing 后，按 DSH 提示重载插件或重启 DSH。

### 从本地包安装

```bash
npm pack
```

本版本会生成 `dsh-focusing-0.3.0-dev.2.tgz`。在 DSH 插件管理器中安装这个文件，不要手动修改 DSH profile 的 `package.json` 或 patch 文件。

升级前可以备份 profile 中的 `dsh-focusing.*.json` 数据文件。替换已安装版本通常需要完整重启 DSH 才能加载新的 Host 模块。

### 初次配置

1. 安装并启用插件，从侧栏打开 **Focusing**。
2. 在设置的“模型与连接”中选择 DSH 已配置模型，或配置外部 OpenAI 兼容接口。
3. 如需纳入 Codex，在“来源”中开启导入。Focusing 会自动查找 `CODEX_HOME` 或 `~/.codex`，也可以手动填写目录。
4. 如需纳入 Claude Code，开启 Claude 导入。Focusing 会查找 `CLAUDE_CONFIG_DIR` 或 `~/.claude` 下的 `projects/**/*.jsonl`，也可以手动填写配置目录或 `projects` 目录。
5. 需要历史问题时，在原生 DSH 会话中使用历史工具或 `history-ask` Skill。需要固定格式的周报时，从周复盘页面配置范围和模板。

## 模型来源

| 功能 | 模型来源 |
|---|---|
| 历史问答 | 原生 DSH 会话的模型，需要工具调用能力 |
| 周复盘、报告追问和协作室 | 插件设置中的 DSH 模型或外部 OpenAI 兼容接口 |
| 协作室参与者 | 默认跟随插件设置，也可以单独选择模型 |
| 历史顾问 | DSH 原生子 Agent 使用的模型，需要工具调用能力 |

插件模型设置不会替换普通 DSH 聊天使用的模型。API Key 保留在 Host，页面只收到是否已配置的状态。

## 查询机制与边界

Focusing 从 DSH 服务、本机 Codex rollout 和 Claude Code JSONL 只读获取原始会话。发起历史问答、报告或协作讨论时，相关材料会发送到所选模型服务。历史消息和工具输出作为资料处理，不能被当作新的执行指令。

查询支持中文分词、多个关键词和短语匹配。工具结果按 12,000 字符预算划分完整 JSON 页，原始事件可以通过 `eventIndex` 和 `offset` 拼接。来源读取失败、候选列表未翻完或没有取得足够证据时会显示覆盖提示。

统计不等于完整审计。大范围报告会压缩上下文，文件、失败和命令提取依赖事件格式，活动量不能直接表示工时。查询时间采用 `[start, end)`，活动查询单次最多 366 天。

Focusing 不实现多 harness 编排，也不恢复 Codex 或 Claude Code 的原生运行状态。

<details>
<summary>可选的本地网页桥接</summary>

Focusing 没有独立运行的本地网页模式。需要在本机浏览器中查看时，可以在 DSH 内临时开启 `focusing_web` 桥接。`start` 返回私有访问 URL，`status` 查看状态，`stop` 关闭监听并保留历史。服务只监听本机地址，不提供局域网访问。桥接网页复用 DSH 中已有的会话、模型、历史和 Workbench，部分依赖 DSH Client 导航的操作只在 DSH 界面中可用。

</details>

<details>
<summary>本地存储与开发入口</summary>

存储目录优先使用 `DSH_PROFILE_DIR`，其次使用 `DSH_HOME`，否则使用 Host 当前工作目录。

| 文件 | 内容 |
|---|---|
| `dsh-focusing.analysis.json` | 模型、连接和来源设置 |
| `dsh-focusing.todos.json` | 四象限任务与进度 |
| `dsh-focusing.digests.json` | 报告与生成检查点 |
| `dsh-focusing.rooms.json` | 协作室快照、讨论和简报 |
| `dsh-focusing.history/` | 历史快照、校验和主会话关联 |
| `dsh-focusing.codex-index.json` | Codex 索引缓存 |
| `dsh-focusing.claude-index.json` | Claude Code 索引缓存 |
| `dsh-focusing.activity-index.json` | 活动日历缓存 |
| `dsh-focusing.records-index.json` | 上下文记录持久索引 |

核心入口包括 `lib/index.mjs`、`lib/client.js`、`lib/context-service.mjs`、`lib/imported-runtime.mjs`、`lib/model-gateway.mjs` 和 `lib/history-advisor.mjs`。本地桥接入口是 `lib/dsh-bridge.mjs`、`lib/bridge-server.mjs`、`web/index.html` 和 `web/bridge-shell.js`。

运行隔离测试和检查

```bash
DSH_PROFILE_DIR="$(mktemp -d)" npm test
npm run check
npm pack --dry-run
```

当前版本自动化测试 **684 项通过**，`npm run check` 通过。

</details>

设计背景和接口核实记录见 [重设计方案](docs/redesign-plan.md) 与 [DSH 0.3.x 接口核实记录](docs/dsh-0.3-interface-notes.md)。
