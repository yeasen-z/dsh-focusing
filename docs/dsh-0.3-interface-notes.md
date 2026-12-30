# DSH 0.3.x 接口核实记录（阶段 0）

核实时间：2026-12-25
运行时版本：**0.3.0-rc.5**（`cordis_inspect` host `Runtime.getVersion`，以及 `$DSH_INSTALL_DIR/package.json` 一致）
插件声明：`package.json` 的 `engines.dsh` 已对齐为 `>=0.3.0-rc.5 <0.4.0`（与已核实的运行时一致）。更早的 DSH 0.2.x 不再声明兼容；0.3.x 后续 rc 的接口变化仍需复核。

> 本记录基于当前安装的文档与源码（`$DSH_INSTALL_DIR`、同目录 `@deepseek-ai/*` 包）。接口在 0.3.x 的后续 rc 仍可能变化，实施新功能时需复核。

## 1. 客户端 Service（`cordis_inspect` client `Service.listService`）

| Service | 已确认的方法（节选） | Focusing 用途 |
|---|---|---|
| `layout` | `selectPanel(panelId \| null)`, `toggleSidebar()`, `openRightbar(track, fullscreen)`, `closeRightbar()`, `beginNavigation()` | 打开 Focusing 主面板、回到会话；不替换 DSH 根布局 |
| `uiWorkspace` | `openSession(target)`, `openWorkspace(workspaceId, beforeOpen?, options?)`, `connectWorkspace(workspaceId, options?)`, `startSession(workspaceId?, options?)`, `forkSession(...)`, `archiveSession(...)`, `unarchiveSession(...)`, `pickDirectory()`, `listDirectory(...)` | 会话/工作区操作全部委托给宿主，不直接写会话存储 |
| `workspaces` | `create({path})`, `rename(workspaceId, title)`, `delete(workspaceId)`, `archiveSession`, `unarchiveSession`, `insertSessionBefore(...)` | 工作区增改/排序；列表数据来自 standard hook `useWorkspaces` |
| `sessions` | `retain`, `using`, `retainInfo(id)`, `refreshProjections(id)`, `search(query, signal)`, `fork(...)`, `scope(id)`, `binding(id)` | 创建草稿/分叉；不复制会话对象 |
| `slots` | `register`, `registerFactory`, `inject(key, callback)` | 向稳定 Slot 注册 Focusing UI |
| `locale` | `bind(ns)`, `register(ns, locale, dict)`, `subscribe` | 文案与语言切换 |
| `theme` | `getTheme`, `setTheme`, `register`, `overrideTokens` | 跟随宿主主题 token |

> `workspaces` 与 `sessions` 的完整契约以对应包 README/类型为准；侧栏优先通过 Slot 标准 props 读取响应式快照，而不是轮询私有接口。

## 2. Slot 拓扑（`Slots.listSubTree`）

### 2.1 关键 Slot

| Slot | cardinality / scope | owner / standard props | 结论 |
|---|---|---|---|
| `root` | single / root | 内置整个 AppFrame；含 `sidebar`, `main`, `shell.overlay` | 不替换 app root |
| `sidebar` | single / root | 整列左侧栏；可替换但会遮蔽原生 UI | 不整体替换，保留原生品牌/新建/折叠/设置外壳 |
| `sidebar.workspaces` | single / root | **owner props**: `wide: boolean`, `expandSidebar: () => void`；**standard props** 包含 `useWorkspaces`, `useSessions`, `useSessionStatus`, `usePanelInfo`, `useWorkspaceAccess`, `useDocumentPortal`, `useMediaQuery`, `useMobile`, `useTheme` 等 | **工作区侧栏的实现位置**；当前内置占用者 `ui-workspace` 的 priority 为 0 |
| `sidebar.workspaces.directoryFlow` | single / root | 由 `sidebar.workspaces` 占用者声明 | 只有替换侧栏时才需处理目录选择流程，MVP 暂不声明 |
| `sidebar.session.row.leading/trailing/hover` | list / root | 原生会话行上的附加位置 | 后续可用于给原生列表添加来源/状态徽标（不替换侧栏时） |
| `sidebar.panellist` | list / root | Focusing 已注册 `id:'focusing'` 的导航入口 | 保留 |
| `main` | keyed / root | `key` 由侧栏入口 id 决定；`conversation` 为内置；Focusing 已注册 `key:'focusing'` 且声明子 Slot `focusing.panel.body` | 保留；Focusing 应用壳挂在此 key |
| `focusing.panel.body` | single / root | Focusing 自有的 Workbench 内容区 | 现阶段仍由 Workbench 填充 |
| `shell.overlay` | list / root | 全窗口浮层 | 设置弹窗/提示/启动器等沿用 |
| `conversation.header.leading` | single / root（现为 DSH 0.2 标签入口所用） | 原生会话头部前导位 | 后续按 0.3 稳定接口复核 |

### 2.2 `single` 的替换规则

`dsh-client-ui-slots` 文档与源码（`SlotCore.register`）确认：

- `single`/`keyed` 等 cell 按 **priority 升序**选择，数值越小越优先；默认 `priority: 0`。
- 相同 cell、相同 priority 重复注册会抛错；**不同 priority 是合法覆盖方式**。
- 因此 `sidebar.workspaces` 可用 `priority: -100` 注册 Focusing 侧栏覆盖内置 `ui-workspace`；禁用/卸载时该注册自动撤销，原生侧栏恢复。
- docs/subsystems/slots.md 将 `single` 标为 replacement point；但对 `sidebar`、`root` 等 shipped UI 的覆盖属于产品级替换，应走特性开关并保留回退路径。

## 3. 数据形状（源码核实）

- `WorkspaceSnapshot`（`dsh-api-workspace-controller/src/client/model.ts`）：
  `{ items: WorkspaceView[], archivedSessionIds, pinnedSessionIds, state: 'idle'|'loading'|'error', phase, error }`
- `WorkspaceView`（`dsh-api-workspace-controller/src/types.ts`）：
  `{ workspaceId, path /* canonical host path */, title, sessionIds, createdAt, updatedAt }`
- `SessionListState`（`dsh-api-session-controller/src/client/sessions/service.ts`）：
  `{ ids: string[], byId: Record<id, SessionSummary>, phase: 'pending'|'ready', projectionsBySession }`
- `SessionSummary` 关键字段：
  `id, title?, displayTitle, cwd?, parentId?, origin?, running, retainedBy（含 mainView 计数）, blank, updatedAt, projectionValues?`
  - 过滤子会话/子 Agent：`parentId` 存在或 `origin === 'subagent'`；空白会话 `blank`；
  - 当前正在查看的会话可用 `retainedBy.mainView > 0` 判断（Focusing 现有标签栏已这样使用）。
- `useSessionStatus` 返回 `ReadonlyMap<sessionId, SessionStatus>`：
  `{ running: boolean|undefined, pendingInteraction: {kind:'approval'|...}|undefined, completionUnread: boolean, completionFailed: boolean }`
- `usePanelInfo` 返回 `{ activePanelId: string|null }`：`null` 表示当前显示会话，`'focusing'` 表示 Focusing 主面板。

## 4. 0.3.0-rc.5 中的实现决定

1. 保留 DSH 原生 `sidebar` 外壳（品牌、新建会话、折叠栏、设置、`sidebar.panellist` 的 Focusing 入口）。
2. 新增界面偏好 `workspaceSidebarEnabled`（默认关闭，设置 → 界面中可开启）；开启时以 `priority: -100` 向 `sidebar.workspaces` 注册 Focusing 的 `FocusingWorkspaceSidebar`，关闭或插件卸载时恢复内置工作区浏览器。
3. 第一版侧栏读取：
   - 原生工作区、原生会话、运行/批准/未读/失败状态：通过 Slot standard props（`useWorkspaces/useSessions/useSessionStatus/usePanelInfo`）；
   - Codex / Claude Code 导入会话：复用现有只读接口 `/api/dsh-focusing.state` 的 `sessions` 列表，按 `cwd` 归入匹配的工作区，未匹配的归入导入目录分组；不新建后端存储。
4. 会话操作走 `uiWorkspace.openSession`（原生）或打开 Focusing 面板并携带工作区/记录目标（导入来源只读）。
5. 工作区首页属于 Focusing 主面板内的新页面 `view: 'workspace'`，保存在现有 `sessionStorage` 页面状态中；侧栏点击工作区名打开，不新增第二套路由库。
6. 不替换 DSH 根布局、不复制会话/消息对象，也不在侧栏中重新实现原生全部管理功能；未覆盖的原生管理能力（搜索/重命名/排序/删除等）列入后续迭代，不做 DOM 级 hack。

## 5. 待后续核实（不属于本次侧栏 MVP 阻塞项）

- Schedule 管理服务及 periodic 任务如何与自定义 preset/Skill 组合（周复盘阶段）。
- `ctx.uiSession`、`useSessionAccess/useWorkspaceAccess` 的具体权限端点语义与侧栏动作可见性映射。
- 原生工作区浏览器在窄屏/抽屉与 `wide=false` 时的具体行为，Focusing 侧栏如何保持一致（当前 MVP 在窄屏退为精简列表）。
- 客户端模块拆分与打包方式（目标：`client/` 源码 + 构建到 `lib/client.js`，保持现有 `./client` 导出与插件加载契约）。

## 6. 参考入口

- `$DSH_INSTALL_DIR/docs/subsystems/slots.md`（Cardinality and scope / Extension rules）
- `$DSH_INSTALL_DIR/docs/user/guide/schedule.zh.md`（Schedule 行为）
- `@deepseek-ai/dsh-client-ui-slots/src/client/index.ts`（`SlotCore.register`、priority 规则）
- `@deepseek-ai/dsh-client-ui-sidebar/src/client/SidebarRoot.tsx`（sidebar 外壳）
- `@deepseek-ai/dsh-client-ui-workspace/src/client/index.ts`（内置 `sidebar.workspaces` 注册）
- `@deepseek-ai/dsh-api-workspace-controller/src/client/model.ts`、`types.ts`
- `@deepseek-ai/dsh-api-session-controller/src/client/sessions/service.ts`
- `@deepseek-ai/dsh-client-ui-session-status/src/client/status.ts`

## 7. 真实 Host 启动验证（隔离 profile）

在 `DSH_HOME` 与 `DSH_PROFILE_DIR` 都指向临时目录的前提下（注意会话环境可能已设置 `DSH_PROFILE_DIR`，必须一并覆盖，否则插件会读写真实 desktop profile）：

1. 用 `dsh plugin --profile web add <仓库路径>` 把本地插件装入临时 profile（需要可用的 `pnpm`；本机通过临时 shim 指向 runtime 的 `pnpm.mjs`）。
2. `dsh --profile web --dump-config` 成功导出组合配置，包含 `dsh-focusing` 与 `focusing-history-advisor` 预设，说明 `engines.dsh` 与 bundle patch 被 0.3.0-rc.5 接受。
3. `dsh --profile web --no-open --host 127.0.0.1 --port 0` 启动真实 Host，日志无错误并打印带 token 的 URL。
4. 用首次访问换取的 cookie 请求：
   - `GET /api/dsh-focusing.weekly` → `ok: true`，`scheduleAvailable: true`，配置为默认值；
   - `GET /api/dsh-focusing.sidebar` → `ok: true`，导入来源默认关闭。
5. `POST /api/dsh-focusing.weekly`：
   - `action: "schedule"` → 真实 DSH Schedule 返回任务 `status: "active"`、`kind: "weekly"`、`time: "17:30:00.000"`、`weekdays: [5]`、`scheduledAt: "2027-01-01T09:30:00.000Z"`（Asia/Shanghai 17:30）；
   - `action: "pause"` → `status: "paused"`；
   - `action: "delete"` → 任务移除、`taskId: null`。
6. 验证后关闭临时 Host 并删除临时目录；真实 desktop profile 未被修改。

尚未验证：真实浏览器中的视觉/交互、模型对 `focus_week_evidence` 与 `weekly-review` Skill 的实际调用、DSH Schedule 到点自动投递及报告生成。

回归（在新增全局只读历史工具、`history-ask` Skill、旧问答隐藏偏好之后）：再次以隔离 `DSH_HOME` + `DSH_PROFILE_DIR` 安装并启动真实 Host，`--dump-config` 正常包含 Focusing，Host 日志无错误，`/api/dsh-focusing.weekly`（`scheduleAvailable: true`）与 `/api/dsh-focusing.sidebar` 均正常响应。全局工具是否出现在真实模型的工具列表中仍以单元测试（开关执行时校验）为准，未在真实模型调用中验证。

无头浏览器验收尝试（未成功）：在隔离 profile 中预置 `workspaceSidebarEnabled: true` 后，用本机 Google Chrome `--headless=new --no-sandbox` 渲染真实 Host URL。沙箱内不加 `--no-sandbox` 时 Chrome 无法初始化；加后能启动并通过 DevTools 协议在空白页评估脚本，但导航到 DSH 页面后目标不再响应 `Runtime.evaluate`，`--dump-dom` 也不返回。因此真实页面的 DOM/视觉验收仍未完成，需在普通桌面浏览器中人工或使用有头自动化复核。
