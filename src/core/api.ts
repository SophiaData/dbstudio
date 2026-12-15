/**
 * 渲染进程可用的 API 面（经 preload 的 contextBridge 暴露为 `window.dbstudio`）。
 *
 * ===== 为什么要有这一层，而不是直接暴露 ipcRenderer =====
 *
 * 直接给渲染进程 `ipcRenderer` 等于把整个主进程的能力面全开，
 * 任何前端代码（包括一个被注入的脚本）都能调任意通道。
 *
 * DBeaver 的对应物是 Eclipse 扩展点——它用「声明式注册 + 容器校验」
 * 来收敛能力面。Web 侧的对等做法就是**显式枚举允许的方法**，
 * 这份接口就是那份白名单。
 *
 * 另一个作用：它是**唯一的跨进程契约**，
 * 主进程实现它、preload 转发它、渲染进程消费它、测试也验它，
 * 三边共用一个类型，改不动就会编译报错。
 */

import type { DataCompareRequest, DataCompareResult, SchemaSnapshot } from './compare'
import type { ConnectionConfig } from './dialect'
import type { TestConnectionResult, DialectInfo, SecretInput } from './driver'
import type {
  DriverCapabilities, EventListing, IndexChangeSpec, LineageEvidence, ObjectRef, ObjectSource,
  PartitionChangeSpec, SearchObjectsResult, SessionListing, TableCreateSpec, TableDescription, UserListing
} from './model'
import type { ExplainResult, QueryOptions, QueryResult, ResultPage, StatementResult } from './resultset'
import type { EditApplyResult, RowUpdate, TransactionState } from './resultset'
import type { CellValue } from './resultset'
import type {
  RecordSqlHistoryInput,
  SavedSql,
  SqlHistoryEntry,
  SqlLibrarySnapshot
} from './sql-library'
import type {
  ImportPreview,
  ImportPreviewRequest,
  ImportProgress,
  ImportRequest,
  ImportResult,
  TransferProgress,
  TransferRequest,
  TransferResult
} from './transfer'

/** 连接在 UI 里的展示态。会话态（是否已连上）单独放，避免和配置混在一起。 */
export interface ConnectionSummary {
  readonly id: string
  readonly name: string
  readonly dialectId: string
  /** 是否已建立会话（宿主进程活着且连接可用）。 */
  readonly connected: boolean
  readonly capabilities: DriverCapabilities | null
  /**
   * 该连接是否已持久化到磁盘。
   *
   * 为什么要这个标记：加了持久化之后出现两种连接——「存过但没连」与
   * 「连上了但没存」。UI 必须能区分，否则用户会以为重启后还在，
   * 或者以为已经保存了实际没有。
   */
  readonly persisted: boolean
  /**
   * 密码（凭据）是否已安全保存。
   *
   * 为什么单独一个字段：`persisted === true` 表示**配置**存下了，
   * 但密码是另一条通道（走 OS SecretStore）。当系统凭据库不可用或写入失败时，
   * native core 将连接标记为 `memory-only`，不会把密码退化成明文或写入配置文件。
   *
   * 于是出现一种必须让用户看见的状态：当前进程可用，但重启后连接不会恢复。
   * 若不给这个字段，用户重启后连接会失败，且完全不知道为什么——
   * 这类"看起来成功、实际少了关键部分"的体验比直接报错更糟。
   *
   * `null` 表示该连接本就不需要密码（例如 SQLite 文件库）。
   */
  readonly secretStored: boolean | null
  readonly credentialState?: 'persisted' | 'memory-only' | 'cleanup-pending'
  readonly warnings?: readonly string[]
  /**
   * 该连接的配置参数（**不含密码**）。
   *
   * 为什么必须暴露：编辑连接时必须能把现有值回填到表单里。
   * 早先没有这个字段，编辑对话框只能显示空白输入框——
   * 用户看不到当前路径，等于"盲改"，一不留神就把能用的配置改坏。
   *
   * 密码**不在这里**（走独立的加密通道，见 secretStored）。
   */
  readonly options: Readonly<Record<string, string | number | boolean>>
}

export interface DbStudioApi {
  /** 列出本机已注册的方言，驱动「新建连接」表单。 */
  listDialects(): Promise<DialectInfo[]>

  /**
   * 列出所有已保存的连接（**不区分是否已连接**）。
   *
   * 语义变化说明：加入持久化前，这里只返回活动连接；
   * 现在返回的是「配置清单」，`connected` 字段表明各自是否有活动会话。
   */
  listConnections(): Promise<ConnectionSummary[]>

  /**
   * 新建连接：**先落盘配置，再尝试连通**。
   *
   * 顺序刻意如此——如果先连后存，连接成功但保存失败时用户会以为已经存了；
   * 而先存后连，连不上至少配置还在，用户可以改参数重试。
   */
  addConnection(config: ConnectionConfig, secret?: SecretInput): Promise<ConnectionSummary>

  /** 为已保存的连接建立会话（`addConnection` 之后的重新连接走这里）。 */
  connectConnection(connectionId: string): Promise<ConnectionSummary>

  /** 关闭会话但**保留配置**。与 `removeConnection` 的区别是后者会删掉配置。 */
  disconnectConnection(connectionId: string): Promise<ConnectionSummary>

  /** 删除连接：关闭会话 + 删除磁盘上的配置与凭据。 */
  removeConnection(connectionId: string): Promise<void>

  /** 只测连通性，不保存连接。 */
  testConnection(config: ConnectionConfig, secret?: SecretInput): Promise<TestConnectionResult>

  /**
   * 列出某个节点的子节点。
   *
   * `nodeId` 的编码规则（主进程负责组装，UI 只当不透明字符串用）：
   *   - `null`                       → 根层，即所有连接
   *   - `connection:<id>`            → 该连接下的第一层（catalog/schema/folder）
   *   - `connection:<id>|<adapterId>`→ adapter 返回的原生 id，前缀了连接归属
   *
   * 为什么要加前缀：adapter 只保证「同一连接内 id 唯一」，
   * 而树里同时挂着多个连接，不加前缀必然撞车。
   */
  listChildren(nodeId: string | null): Promise<ObjectRef[]>

  /** 读取表结构。按需调用——不要在列目录时预取。 */
  describeTable(tableNodeId: string): Promise<TableDescription>

  /**
   * 读取一个已连接数据源的结构快照，供比较使用。
   *
   * 只读：不生成、不执行同步 SQL。schema 为空时读取该连接直接可见的表和视图。
   */
  captureSchemaSnapshot(connectionId: string, schema?: string | null): Promise<SchemaSnapshot>

  /**
   * 按主键（或指定唯一列）比较两张表的数据。
   *
   * 只读：返回差异和同步 SQL，不执行任何写操作；同步计划里的 DELETE 需要用户另行确认执行。
   */
  compareTableData(request: DataCompareRequest): Promise<DataCompareResult>

  /**
   * 执行 SQL，返回第一页结果。
   *
   * `nodeId` 指明在哪个连接上执行（复用树节点的连接归属编码）。
   * 返回值带 `cursorId`，后续用 `fetchResultPage` 随机取页。
   */
  runQuery(nodeId: string, sql: string, options?: QueryOptions): Promise<QueryResult>

  /**
   * 执行一条 SQL 语句（查询、DML 或 DDL）。
   * 返回 rows / affected / ddl 三态联合结果。
   */
  executeStatement(nodeId: string, sql: string, options?: QueryOptions): Promise<StatementResult>

  /** 按当前连接方言生成执行计划。 */
  explain(nodeId: string, sql: string): Promise<ExplainResult>

  /**
   * 从游标按偏移量取一页。
   *
   * 这个是结果集网格虚拟滚动的主通道：网格滚到哪里就要哪一页，
   * **不要**在渲染进程里攒全量数据（见 core/resultset.ts 文件头说明）。
   */
  fetchResultPage(cursorId: string, offset: number, limit: number): Promise<ResultPage>

  /** 释放游标。网格关闭 / 用户切换查询时调用。 */
  closeCursor(cursorId: string): Promise<void>

  /** 便捷方法：直接读一张表/视图的全部行列结构，等价于对表生成 SELECT。 */
  previewTable(nodeId: string, limit?: number): Promise<QueryResult>
  /** 按对象 id 让驱动生成「读取该表/视图」的 SELECT（表名限定由驱动决定）。 */
  tableSelectSql(nodeId: string): Promise<string>

  /**
   * 应用一批行更新。**不会自动提交**，必须显式 `commitTransaction`。
   *
   * `tableNodeId` 是表节点 id（携带连接归属），`updates` 里用**可靠唯一行标识值**定位行。
   * 主键优先；没有主键时，驱动可以使用满足安全条件的非空 UNIQUE 键。
   * 无可靠唯一键的表会被拒绝——这条规则在 adapter 侧强制，不依赖 UI 自觉。
   */
  applyEdits(tableNodeId: string, updates: readonly RowUpdate[]): Promise<EditApplyResult>

  /** 提交事务。 */
  commitTransaction(nodeId: string): Promise<TransactionState>

  /** 回滚事务。幂等。 */
  rollbackTransaction(nodeId: string): Promise<TransactionState>

  /**
   * 取消某个节点所属连接上正在执行的查询。
   *
   * 为什么需要 `nodeId`：UI 上可能有多个连接同时开着查询，
   * "取消"必须指明是**哪一个连接**的查询——主进程没法凭空猜。
   * 节点 id 同时能定位连接与 adapterId，与其它方法保持同一套寻址方式。
   *
   * 返回 true 表示后端确实中断了查询；false 表示无法取消（比如 SQLite 驱动）
   * 或当时并没有在跑的查询。UI 应先看能力的 `supportsCancel`，再据返回值提示。
   */
  cancelQuery(nodeId: string, signalId?: string): Promise<boolean>

  /** 查询当前事务状态，用于 UI 决定按钮可用性与「有未提交改动」提示。 */
  transactionState(nodeId: string): Promise<TransactionState>

  // ---- 增删与完整取值（第五阶段） ----

  /**
   * 插入一行（**不自动提交**，需显式 commit）。
   *
   * `tableNodeId` 是表节点 id；`values` 是「列名 → 值」。
   * 返回 `keyValues`（新行的主键值；驱动未能回填时可以为空），让 UI 能立刻定位这一行。
   */
  insertRow(
    tableNodeId: string,
    values: Readonly<Record<string, CellValue>>
  ): Promise<{ affected: number; keyValues: Record<string, CellValue> }>

  /**
   * 按可靠唯一行标识批量删除行（**不自动提交**）。
   *
   * `keys` 每个元素定位一行。空数组会被拒绝——空 WHERE 的 DELETE 会清空整表。
   */
  deleteRows(
    tableNodeId: string,
    keys: readonly Readonly<Record<string, CellValue>>[]
  ): Promise<EditApplyResult>

  /**
   * 统计表的总行数。
   *
   * 这是**显式动作**：大表上是全表扫描，绝不能由列目录等懒加载路径顺带触发。
   */
  countRows(tableNodeId: string, options?: { signalId?: string }): Promise<number>

  /**
   * 取某单元格的**完整值**（结果集平时会把超长文本截断到
   * `MAX_CELL_TEXT_CHARS`，这个接口按需取全文）。
   */
  fetchCellValue(cursorId: string, rowIndex: number, columnIndex: number): Promise<CellValue>

  // ---- DDL 与编辑连接（第六阶段） ----

  /**
   * 建表。成功后**必须立刻能在 listChildren 里看到**（DDL 已生效，不在未提交事务里）。
   * `spec` 见 `core/model.ts` 的 `TableCreateSpec`。
   */
  createTable(connectionId: string, spec: TableCreateSpec): Promise<void>

  /**
   * 删表。`nodeId` 是**节点 id**（`connection:c1|table:users`）。
   * 主进程只解析连接归属，完整 adapterId 交给宿主，由 adapter 解析表名。
   */
  dropTable(nodeId: string): Promise<void>

  /** 建视图：`CREATE VIEW <viewName> AS <selectSql>`。 */
  createView(connectionId: string, viewName: string, selectSql: string): Promise<void>

  /** 删视图。`nodeId` 是节点 id（`connection:c1|view:v`）。 */
  dropView(nodeId: string): Promise<void>

  /**
   * MySQL 分区变更：新增、删除或 REORGANIZE 拆分分区。
   * `nodeId` 是表节点；DDL 会隐式提交，所以在事务中被拒绝。
   */
  partitionTable(nodeId: string, spec: PartitionChangeSpec): Promise<void>

  /**
   * MySQL 索引变更：新增、删除或修改既有索引。
   * 修改走单条 DROP+ADD，中途不会出现索引空窗。
   */
  indexTable(nodeId: string, spec: IndexChangeSpec): Promise<void>

  /** MySQL 会话列表（只读）。`connectionId` 是连接节点或连接 id。 */
  listSessions(connectionId: string): Promise<SessionListing>

  /** 终止指定 MySQL 会话；当前会话不可终止。 */
  killSession(connectionId: string, sessionId: number): Promise<void>

  /** MySQL 事件调度与调度器状态（只读）。 */
  listEvents(connectionId: string, filter?: { schema?: string }): Promise<EventListing>

  /** MySQL 用户与全局权限（只读，不含口令或密码材料）。 */
  listUsers(connectionId: string): Promise<UserListing>

  /** 新建数据库。`connectionId` 接受连接节点或裸 id；库名有白名单校验。 */
  createDatabase(connectionId: string, database: string, ifNotExists?: boolean): Promise<void>

  /** 跨库按名称搜索表、视图、列、例程与触发器。 */
  searchObjects(connectionId: string, request: { keyword: string; kinds?: readonly string[]; schema?: string; limit?: number }): Promise<SearchObjectsResult>

  /** 读取字段血缘证据：外键、列清单与视图定义。 */
  lineageEvidence(connectionId: string, request: { table: string; column: string; schema?: string }): Promise<LineageEvidence>

  /** 新建账号。 */
  createUser(connectionId: string, user: string, host: string, password: string): Promise<void>

  /** 删除账号。 */
  dropUser(connectionId: string, user: string, host: string): Promise<void>

  /** 授予权限；scope 形如 {kind:'global'} / {kind:'database',database} / {kind:'table',database,table}。 */
  grantPrivilege(
    connectionId: string,
    user: string,
    host: string,
    privileges: readonly string[],
    scope: Record<string, string>,
    withGrantOption?: boolean
  ): Promise<void>

  /** 回收权限。 */
  revokePrivilege(
    connectionId: string,
    user: string,
    host: string,
    privileges: readonly string[],
    scope: Record<string, string>
  ): Promise<void>

  /** 读取真实对象源码。`nodeId` 形如 `connection:c1|view:db.v`。 */
  objectSource(nodeId: string): Promise<ObjectSource>
  /** 重命名表。`nodeId` 是节点 id（`connection:c1|table:users`）。 */
  renameTable(nodeId: string, newName: string): Promise<void>

  /**
   * 编辑已保存的连接（改配置 / 改密码）。
   *
   * **语义**：更新落盘配置 → 若当前已连接则断开重连（否则新配置不生效，
   * 用户会困惑"我改了为什么还连旧的"）→ 返回新的 summary。
   * `config` 是部分更新（只传要改的字段）。
   */
  updateConnection(
    connectionId: string,
    config: Partial<ConnectionConfig>,
    secret?: SecretInput
  ): Promise<ConnectionSummary>

  // ---- SQL 历史与收藏（第八阶段） ----

  /** 读取历史与收藏快照。历史按最新在前，收藏按最近保存在前。 */
  listSqlLibrary(): Promise<SqlLibrarySnapshot>

  /** 记录一条**实际执行过**的语句。成功与失败都记录。 */
  recordSqlHistory(input: RecordSqlHistoryInput): Promise<SqlHistoryEntry>

  /** 新增（`id === null`）或更新一条收藏。 */
  saveSql(id: string | null, name: string, sql: string): Promise<SavedSql>

  /** 删除收藏（幂等）。 */
  removeSavedSql(id: string): Promise<void>

  /** 清空执行历史，不动收藏。 */
  clearSqlHistory(): Promise<void>

  // ---- 流式导出（P2.1） ----

  /**
   * 启动一个流式导出任务。**立即返回**任务 id 与初始进度，
   * 导出在后台跑——渲染进程永远不接触行数据，内存不随总行数增长。
   *
   * 参数错误（格式不支持、路径为空、来源不完整）会**同步抛错**，
   * 便于 UI 立刻给出反馈；真正的导出失败则体现在任务状态里。
   *
   * 注意：导出结果是**分页读取**得到的，不是时间点快照
   * （`consistency: 'live-paged'`），UI 应如实告知用户。
   */
  startTransfer(request: TransferRequest): Promise<TransferProgress>

  /** 查询导出任务进度。未知任务 id 返回 null。 */
  getTransferProgress(taskId: string): Promise<TransferProgress | null>

  /**
   * 取消导出任务。
   *
   * 返回 true 表示已接受取消；false 表示任务不存在、已结束，
   * 或已进入不可取消的原子提交阶段。
   *
   * 这是**任务级**取消：不会影响同一连接上正在跑的其它查询。
   */
  cancelTransfer(taskId: string): Promise<boolean>

  /** 等待导出任务结束，返回终态结果。 */
  waitTransfer(taskId: string): Promise<TransferResult>

  // ---- CSV 导入（P2.3） ----

  /** 在主进程读取并有界解析 CSV；完整文件内容不会跨 IPC。 */
  previewImport(request: ImportPreviewRequest): Promise<ImportPreview>

  /** 启动 CSV 导入任务。主进程读取文件并分批写库，renderer 不接触行内容。 */
  startImport(request: ImportRequest): Promise<ImportProgress>

  /** 查询导入进度。未知任务 id 返回 null。 */
  getImportProgress(taskId: string): Promise<ImportProgress | null>

  /** 请求取消导入；当前批次结束后回滚。提交阶段返回 false。 */
  cancelImport(taskId: string): Promise<boolean>

  /** 等待导入结束，返回终态与失败位置。 */
  waitImport(taskId: string): Promise<ImportResult>

  /**
   * 打开系统文件选择框，让用户挑一个 CSV 文件。
   *
   * 返回值只有三种：
   *   - `string`：用户选中的**绝对路径**（单选，一次只给一个文件）
   *   - `null`：用户取消、什么都没选、或没有可用的发起窗口
   *
   * ===== 刻意不做的三件事 =====
   *
   * 1. **不读文件、不回传文件内容。** 这里只解决"文件在哪"，
   *    内容解析仍然是主进程的事（`previewImport` / `startImport`）。
   *    渲染进程拿到 CSV 全文没有任何好处，只有内存与越权的风险。
   * 2. **不返回未经用户授权的路径。** 取消就是 `null`，
   *    绝不会"随便给一个默认路径"——那等于替用户决定了数据来源。
   * 3. **不接受调用方传入路径。** 参数为空即"请弹框"，
   *    不提供"指定要打开哪个文件"的通道。
   *
   * 对话框异常会向调用方传播，UI 应显示错误；只有取消、空结果或没有发起窗口才返回 `null`。
   */
  chooseImportFile(): Promise<string | null>

  /** 选择 .sql 文件并读回内容；只接受 .sql 后缀。仅打开文件，不自动执行。 */
  chooseSqlFile(): Promise<{ path: string; content: string } | null>
}

/** preload 注入到 window 上的全局名。 */
export const API_GLOBAL = 'dbstudio' as const

/** IPC 通道名常量。集中定义，避免主/预加载两处手写字符串写错。 */
export const IPC = {
  listDialects: 'dbstudio:listDialects',
  listConnections: 'dbstudio:listConnections',
  addConnection: 'dbstudio:addConnection',
  connectConnection: 'dbstudio:connectConnection',
  disconnectConnection: 'dbstudio:disconnectConnection',
  removeConnection: 'dbstudio:removeConnection',
  testConnection: 'dbstudio:testConnection',
  listChildren: 'dbstudio:listChildren',
  describeTable: 'dbstudio:describeTable',
  captureSchemaSnapshot: 'dbstudio:captureSchemaSnapshot',
  compareTableData: 'dbstudio:compareTableData',
  runQuery: 'dbstudio:runQuery',
  executeStatement: 'dbstudio:executeStatement',
  explain: 'dbstudio:explain',
  fetchResultPage: 'dbstudio:fetchResultPage',
  closeCursor: 'dbstudio:closeCursor',
  previewTable: 'dbstudio:previewTable',
  tableSelectSql: 'dbstudio:tableSelectSql',
  applyEdits: 'dbstudio:applyEdits',
  commitTransaction: 'dbstudio:commitTransaction',
  rollbackTransaction: 'dbstudio:rollbackTransaction',
  transactionState: 'dbstudio:transactionState',
  insertRow: 'dbstudio:insertRow',
  deleteRows: 'dbstudio:deleteRows',
  countRows: 'dbstudio:countRows',
  fetchCellValue: 'dbstudio:fetchCellValue',
  createTable: 'dbstudio:createTable',
  dropTable: 'dbstudio:dropTable',
  createView: 'dbstudio:createView',
  dropView: 'dbstudio:dropView',
  renameTable: 'dbstudio:renameTable',
  partitionTable: 'dbstudio:partitionTable',
  indexTable: 'dbstudio:indexTable',
  listSessions: 'dbstudio:listSessions',
  killSession: 'dbstudio:killSession',
  listEvents: 'dbstudio:listEvents',
  listUsers: 'dbstudio:listUsers',
  createDatabase: 'dbstudio:createDatabase',
  searchObjects: 'dbstudio:searchObjects',
  lineageEvidence: 'dbstudio:lineageEvidence',
  createUser: 'dbstudio:createUser',
  dropUser: 'dbstudio:dropUser',
  grantPrivilege: 'dbstudio:grantPrivilege',
  revokePrivilege: 'dbstudio:revokePrivilege',
  objectSource: 'dbstudio:objectSource',
  cancelQuery: 'dbstudio:cancelQuery',
  updateConnection: 'dbstudio:updateConnection',
  listSqlLibrary: 'dbstudio:listSqlLibrary',
  recordSqlHistory: 'dbstudio:recordSqlHistory',
  saveSql: 'dbstudio:saveSql',
  removeSavedSql: 'dbstudio:removeSavedSql',
  clearSqlHistory: 'dbstudio:clearSqlHistory',
  startTransfer: 'dbstudio:startTransfer',
  getTransferProgress: 'dbstudio:getTransferProgress',
  cancelTransfer: 'dbstudio:cancelTransfer',
  waitTransfer: 'dbstudio:waitTransfer',
  previewImport: 'dbstudio:previewImport',
  startImport: 'dbstudio:startImport',
  getImportProgress: 'dbstudio:getImportProgress',
  cancelImport: 'dbstudio:cancelImport',
  waitImport: 'dbstudio:waitImport',
  chooseImportFile: 'dbstudio:chooseImportFile',
  chooseSqlFile: 'dbstudio:chooseSqlFile'
} as const

/**
 * 节点 id 的编解码。
 *
 * 放在 core 里而不是主进程里，是为了让**测试与渲染进程都能用同一套规则**
 * 构造/解析 id；如果只有主进程知道怎么拼，测试就只能靠猜。
 */
export const NodeId = {
  CONNECTION_PREFIX: 'connection:',
  /** 连接根节点 id。 */
  connection(connectionId: string): string {
    return `${NodeId.CONNECTION_PREFIX}${connectionId}`
  },
  /** 把 adapter 返回的原生 id 加上连接归属。 */
  scoped(connectionId: string, adapterId: string): string {
    return `${NodeId.CONNECTION_PREFIX}${connectionId}|${adapterId}`
  },
  /** 解析节点 id。根节点返回 null。 */
  parse(nodeId: string): { connectionId: string; adapterId: string | null } | null {
    if (!nodeId.startsWith(NodeId.CONNECTION_PREFIX)) return null
    const rest = nodeId.slice(NodeId.CONNECTION_PREFIX.length)
    const sep = rest.indexOf('|')
    if (sep === -1) return { connectionId: rest, adapterId: null }
    return { connectionId: rest.slice(0, sep), adapterId: rest.slice(sep + 1) }
  }
} as const
