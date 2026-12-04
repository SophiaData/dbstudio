# MySQL 能力矩阵：dbstudio 对照 DBeaver 与 dbx

## 口径

能力位取自 dbx 官方 `database-drivers.manifest.json` 的 MySQL 条目（16 项），
这是唯一给出穷举清单的公开来源；DBeaver 侧按官方 MySQL 文档与长期 open 的
issue（#2627 分区、#9329 改索引）补充。

dbstudio 一栏只认 `src/core/api.ts` 里真实存在的契约方法；
"有"表示 API 面存在且驱动有对应实现，"缺"表示 API 面无此方法。

## 能力矩阵

| 能力位 | dbx | DBeaver | dbstudio | 依据 / 备注 |
|---|---|---|---|---|
| queryExecution | ✅ | ✅ | ✅ | `runQuery` / `executeStatement` |
| objectBrowser | ✅ | ✅ | ✅ | `listChildren` |
| metadataBrowse | ✅ | ✅ | ✅ | `describeTable`（含索引、外键、CHECK、触发器、分区） |
| tableDataEdit | ✅ | ✅ | ✅ | `applyEdits` / `insertRow` / `deleteRows` |
| tableStructureEdit | ✅ | ✅ | ✅ | `createTable` / `renameTable`；**分区与索引变更为本项目新增** |
| schemaSearch | ✅ | ✅ | ✅ | `searchObjects` 由 MySQL 管理面板调用；跨库搜表/视图/列/例程/触发器，带 LIKE 通配符转义与结果上限 |
| databaseCreate | ✅ | ✅ | ✅ | `createDatabase`（库名白名单校验） |
| diagram | ✅ | ✅ | ✅ | ER 关系图（renderer） |
| sqlExplain | ✅ | ✅ | ⚠️ | `explain` 仅接受单条、无绑定参数的 `SELECT`；不支持 `ANALYZE` |
| tableImport | ✅ | ✅ | ✅ | `startImport` / `previewImport` |
| dataTransfer | ✅ | ✅ | ✅ | `startTransfer`（`transferSupportLevel: verified` 对标） |
| sqlFileExecution | ✅ | ✅ | ⚠️ | `chooseSqlFile` 仅读取并打开 `.sql`（后缀校验、16 MiB 上限）；不会自动执行，用户审阅后通过既有 SQL 编辑器显式执行 |
| objectSource | ✅ | ✅ | ✅ | `DbStudioApi.objectSource`、MySQL 管理面板可读取视图/例程/触发器源码 |
| userAdmin | ✅ | ✅ | ✅ | `createUser` / `dropUser` / `grantPrivilege` / `revokePrivilege`，由 MySQL 管理面板调用；权限与授权范围走白名单 |
| fieldLineage | ✅ | ✅ | ✅ | `DbStudioApi.lineageEvidence` 由 MySQL 管理面板调用；按 certain/likely/possible 分档 |
| driverManagement | ❌ | ✅ | — | dbx 亦不支持；本项目不以此对标 |

统计：16 个能力位中，dbstudio 当前 13 项完整接入、2 项部分支持（`sqlFileExecution` 仅读取并打开文件，不自动执行；MySQL `sqlExplain` 仅支持单条无绑定 `SELECT`）、1 项不支持（`driverManagement`）。

## 双雄共同的空白（本项目已补齐）

| 能力 | dbx | DBeaver | dbstudio | 证据 |
|---|---|---|---|---|
| MySQL 表分区管理 | ❌ | ❌（#2627 长期 open） | ✅ 读 + 追加/拆分/删除 | `partition_metadata_live.rs`、`partition_admin_live.rs`、`partition_tree_live.rs` |
| 修改既有索引 | ❌ | ❌（#9329 长期 open） | ✅ 单条 DROP+ADD 原子替换 | `index_admin_live.rs` |
| 会话进程管理 | 部分 | ✅ | ✅ 列表 + 终止（拒绝自杀） | `session_admin_live.rs` |
| 事件调度 | ✅ | ✅ | ✅ 读事件与调度器状态 | `events_users_live.rs` |

以上四项在仓库中保留了真实 MySQL 8.0.46 的历史开发模式验收记录，并经 `dbstudio_core::Application::call`
（Tauri 桌面端唯一入口）复验；这不是当前工作树变更的 CI 通过证据，后者必须以新的 GitHub Actions artifact 为准。

## 界面验证状态

以下操作已在真实运行的 Tauri 桌面端（开发模式，连接真实 MySQL 8.0.46）中执行，
每一步都从真实库独立读回确认：

| 操作 | 界面反馈 | 真实库读回 |
|---|---|---|
| 连接 MySQL | 显示「已连接」 | 会话建立 |
| 展开对象树 | 显示 Tables/Views 与真实表 | `g2`、`part_demo`、`pt_probe` |
| MySQL 管理面板 | 9 个页签全部渲染 | — |
| 会话列表 | 标记当前会话 | 真实进程列表 |
| 对象搜索 | 命中并显示 nodeId | `part_demo` / `table:testdb.part_demo` |
| 执行 DDL 建表 | 已执行 2 条语句 | 表存在 |
| 新增索引 | 索引变更已完成 | `idx_ui_probe` 存在 |
| 新建库 | 新建库完成 | 数据库存在 |
| 新增分区 | 分区变更已完成 | `p0`、`p1` 均存在 |
| 字段血缘 | 识别到外键 `fk_lc` 与同名列 | `fk_lc` → `lineage_parent.id` |
| 对象源码 | 返回完整视图定义 | `lineage_view` 存在 |
| 事件调度 | 调度器 `ON`，读到事件状态 | `ui_event_demo` 状态 `DISABLED` |
| 用户列表 | 读到账号与全局权限 | — |
| 删除分区（取消） | 弹确认框，取消后无状态变化 | `p0`、`p1` 均仍在 |
| 删除分区（确认） | 分区变更已完成 | 只剩 `p0` |

## 与双雄的已知差距

1. MySQL 的 `explain` 目前只接受单条、无绑定参数的 `SELECT`，不支持 `ANALYZE`。
2. `CALL` 与 stored procedure 的多结果集尚未支持；管理查询路径明确拒绝，避免只消费部分结果集。
3. 「打开 SQL 文件」只读取并填入编辑器，不自动执行；批量脚本需由用户在编辑器中审阅并显式执行。
4. 上述历史桌面验收在**开发模式**运行，未覆盖正式安装包分发、签名与公证。当前变更的验收证据须以 GitHub Actions artifact 为准。
5. 破坏性操作的界面确认流程以删除分区为样本验证过取消与确认两个方向；其余破坏性操作共用确认组件。
6. 应用重启后已保存连接会显示未连接，需要显式重连；这是会话生命周期行为，不是缺陷，但属于用户可感知的体验细节。

## CI 验收方式

所有测试、真库 fixture、桌面验收只通过 GitHub Actions 执行；不得在本地运行测试、构建或 Docker。
需要手动复验时，在 GitHub Actions 中运行 `native-verify` workflow，选择 `scope: databases`。该 workflow 会创建合成 PostgreSQL/MySQL 与 Redis/Kafka secure fixtures；数据库 fixture 按 suite 输出状态行到 Actions job log，原始凭据和诊断报告只留在 runner 私有目录。当前上传的 `native-secure-status` artifact 只代表 secure fixture，不代表 PostgreSQL/MySQL suite 结果。

数据库验收以 workflow job/step 成功以及每个 required suite 的 `passed` 状态行作为证据；`blocked`、`failed`、`not-run`、`skipped` 均不得记为通过。
